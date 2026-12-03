<?php

use App\Http\Controllers\DeveloperWorkspaceController;
use App\Http\Controllers\ViewDeviceController;
use App\Models\Api\DeviceLog;
use App\Models\ConfigVersions;
use App\Models\Device;
use App\Models\FirmwareVersions;
use App\Models\SolarTrackerRemoteControl;
use App\Models\User;
use App\Notifications\DeviceStatusChangedActivity;
use Illuminate\Contracts\Console\Kernel;
use Illuminate\Contracts\Debug\ExceptionHandler;
use Illuminate\Http\Request;
use Illuminate\Mail\Events\MessageSent;
use Illuminate\Mail\Transport\ArrayTransport;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;

// This harness is not routable in a deployed app and refuses every non-test database.
$fixtureRoot = getenv('OBSIDIAN_BROWSER_TEST_ROOT');
$databasePath = getenv('DB_DATABASE');
if (getenv('OBSIDIAN_BROWSER_TEST') !== '1' || getenv('APP_ENV') !== 'testing'
    || getenv('DB_CONNECTION') !== 'sqlite' || ! $fixtureRoot || ! $databasePath
    || ! preg_match('/^obsidian-browser-[\w-]+$/', basename($fixtureRoot))
    || realpath(dirname($fixtureRoot)) !== realpath(sys_get_temp_dir())
    || realpath($databasePath) !== realpath($fixtureRoot.DIRECTORY_SEPARATOR.'database.sqlite')) {
    throw new RuntimeException('Browser fixtures require an isolated temporary SQLite database.');
}

require_once dirname(__DIR__, 2).'/vendor/autoload.php';
$app = require dirname(__DIR__, 2).'/bootstrap/app.php';
if (DIRECTORY_SEPARATOR === '\\') {
    $app->addAbsoluteCachePathPrefix(substr($fixtureRoot, 0, 3));
}
$app->useStoragePath($fixtureRoot.DIRECTORY_SEPARATOR.'storage');
$app->make(Kernel::class)->bootstrap();

if (config('database.default') !== 'sqlite'
    || realpath(config('database.connections.sqlite.database')) !== realpath($databasePath)) {
    throw new RuntimeException('Browser tests cannot connect to the configured application database.');
}
config([
    'app.developer_email' => 'developer@browser.example.test',
    'mail.default' => 'array',
    'logging.default' => 'null',
    'redis-workloads.enabled' => false,
    'filesystems.default' => 'local',
    'filesystems.disks.local.root' => $fixtureRoot.DIRECTORY_SEPARATOR.'storage'.DIRECTORY_SEPARATOR.'app',
    'filesystems.disks.public.root' => $fixtureRoot.DIRECTORY_SEPARATOR.'storage'.DIRECTORY_SEPARATOR.'app'.DIRECTORY_SEPARATOR.'public',
]);
// The cookie exists only in this guarded harness, so real signed links and native
// form redirects can exercise the fallback auth renderer without changing URLs.
if (($_COOKIE['obsidian_browser_auth_renderer'] ?? null) === 'legacy') {
    config(['frontend.vue3.auth' => false]);
}
$app->make(ExceptionHandler::class)->reportable(function (Throwable $error) {
    file_put_contents('php://stderr', get_class($error).': '.$error->getMessage().PHP_EOL);
});

// Capture only dedicated synthetic authentication recipients after the real array
// transport accepts their rendered mail. Links stay in private temporary storage.
$authMailRecipients = [];
foreach (['reset', 'verify', 'register'] as $purpose) {
    foreach (['modern', 'legacy'] as $renderer) {
        foreach (['desktop', 'mobile'] as $project) {
            $authMailRecipients[] = 'auth-'.$purpose.'-'.$renderer.'-'.$project.'@browser.example.test';
        }
    }
}
$authMailPath = static function (string $email, string $kind) use ($fixtureRoot): string {
    return $fixtureRoot.DIRECTORY_SEPARATOR.'auth-mail-'.$kind.'-'.hash('sha256', $email).'.json';
};
$authMailTransport = new class($authMailRecipients, $authMailPath) extends ArrayTransport
{
    private array $recipients;

    private $path;

    public function __construct(array $recipients, callable $path)
    {
        parent::__construct();
        $this->recipients = $recipients;
        $this->path = $path;
    }

    public function send(Swift_Mime_SimpleMessage $message, &$failedRecipients = null)
    {
        foreach (array_keys($message->getTo() ?? []) as $email) {
            if (in_array($email, $this->recipients, true) && is_file(($this->path)($email, 'failure'))) {
                throw new Swift_TransportException('Synthetic browser mail delivery failure.');
            }
        }

        return parent::send($message, $failedRecipients);
    }
};
$app->make('mailer')->setSwiftMailer(new Swift_Mailer($authMailTransport));
Event::listen(MessageSent::class,
    static function ($event) use ($authMailRecipients, $authMailPath) {
        $recipients = array_keys($event->message->getTo() ?? []);
        if (count($recipients) !== 1 || ! in_array($recipients[0], $authMailRecipients, true)) {
            return;
        }
        preg_match_all('/href="([^"]+)"/', $event->message->getBody(), $matches);
        foreach ($matches[1] as $href) {
            $url = html_entity_decode($href, ENT_QUOTES | ENT_HTML5, 'UTF-8');
            if (parse_url($url, PHP_URL_HOST) !== '127.0.0.1'
                || parse_url($url, PHP_URL_PORT) !== 8127
                || ! preg_match('#^/(password/reset|email/verify)/#', parse_url($url, PHP_URL_PATH) ?? '')) {
                continue;
            }
            file_put_contents($authMailPath($recipients[0], 'delivery'), json_encode([
                'email' => $recipients[0], 'url' => $url,
            ], JSON_THROW_ON_ERROR), LOCK_EX);
            break;
        }
    });
Route::put('/__browser-fixtures/auth-mail',
    static function (Request $request) use ($authMailRecipients, $authMailPath) {
        $values = $request->validate([
            'email' => ['required', Rule::in($authMailRecipients)],
            'fail' => ['required', 'boolean'],
        ]);
        $path = $authMailPath($values['email'], 'failure');
        if ($values['fail']) {
            file_put_contents($path, 'true', LOCK_EX);
        } elseif (is_file($path)) {
            unlink($path);
        }

        return response()->noContent();
    });
Route::get('/__browser-fixtures/auth-mail',
    static function (Request $request) use ($authMailRecipients, $authMailPath) {
        $values = $request->validate([
            'email' => ['required', Rule::in($authMailRecipients)],
        ]);
        $user = User::where('email', $values['email'])->firstOrFail();
        $path = $authMailPath($values['email'], 'delivery');

        return response()->json([
            'delivery' => is_file($path) ? json_decode(file_get_contents($path), true, 512, JSON_THROW_ON_ERROR) : null,
            'verified' => $user->hasVerifiedEmail(),
            'activity_email_enabled' => $user->settings->receive_app_activity_emails,
            'notification_count' => $user->notifications()->count(),
        ]);
    });

// These routes exist only behind the disposable-database checks above. The live
// browser test removes only the tagged readings that it created.
Route::get('/__browser-fixtures/legacy-login', function () {
    config(['frontend.vue3.auth' => false]);

    return view('auth.login');
})->middleware('web');

Route::get('/__browser-fixtures/devices/{id}/legacy', function ($id) {
    config(['frontend.vue3.view_device' => false, 'frontend.vue3.workspace' => false]);

    return app(ViewDeviceController::class)->show($id);
})->middleware(['web', 'auth', 'verified', 'browser.device']);

Route::get('/__browser-fixtures/developer/legacy', function (Request $request) {
    config(['frontend.vue3.developer' => false, 'frontend.vue3.workspace' => false]);

    return app(DeveloperWorkspaceController::class)->index($request);
})->middleware(['web', 'auth', 'verified', 'browser.developer']);

Route::delete('/__browser-fixtures/firmware', function (Request $request) {
    $values = $request->validate([
        'prefix' => ['required', 'string', 'regex:/\ABROWSER-MUTATION-(modern|legacy)-(desktop|mobile)\z/'],
    ]);
    foreach (FirmwareVersions::where('prefix', $values['prefix'])->get() as $firmware) {
        Storage::disk('local')->delete($firmware->file_path);
        $firmware->delete();
    }

    return response()->noContent();
})->middleware(['web', 'auth', 'verified', 'browser.developer']);

Route::delete('/__browser-fixtures/config', function (Request $request) {
    $values = $request->validate([
        'prefix' => ['required', 'string', 'regex:/\ABROWSER-MUTATION-(modern|legacy)-(desktop|mobile)\z/'],
    ]);
    foreach (ConfigVersions::where('prefix', $values['prefix'])->get() as $configuration) {
        Storage::disk('local')->delete($configuration->file_path);
        $configuration->delete();
    }

    return response()->noContent();
})->middleware(['web', 'auth', 'verified', 'browser.developer']);

Route::post('/__browser-fixtures/telemetry', function (Request $request) {
    $values = $request->validate([
        'temp' => 'required|numeric',
        'ps_avg' => 'required|numeric',
        'pds' => 'required|numeric',
        'config_ota' => 'sometimes|array',
        'firmware_version' => 'nullable|string|max:255',
        'config_version' => 'nullable|string|max:255',
        'prefix' => 'nullable|string|max:255',
        'cts' => 'sometimes|nullable|integer',
    ]);
    $serial = 'BROWSER-SIMULATOR-1';
    abort_unless(Device::where('serial_no', $serial)->exists(), 404);
    $latest = DeviceLog::where('serial_no', $serial)->max('updated_at');
    $recordedAt = $latest && Carbon\Carbon::parse($latest)->gte(now())
        ? Carbon\Carbon::parse($latest)->addSecond()
        : now();
    $reading = new DeviceLog([
        'serial_no' => $serial,
        'data' => array_merge($values, [
            'ps1' => 35, 'ps2' => 45, 'motor_speed' => 0, 'state' => 'solar-track',
            'cts' => array_key_exists('cts', $values) ? $values['cts'] : 1,
            'browser_live_fixture' => true,
        ]),
    ]);
    $reading->created_at = $recordedAt;
    $reading->updated_at = $recordedAt;
    $reading->save();

    return response()->json(['id' => $reading->id], 201);
});
Route::delete('/__browser-fixtures/telemetry/{id}', function (int $id) {
    $reading = DeviceLog::where('serial_no', 'BROWSER-SIMULATOR-1')->findOrFail($id);
    abort_unless(($reading->data['browser_live_fixture'] ?? false) === true, 403);
    $reading->delete();

    return response()->noContent();
});

Route::post('/__browser-fixtures/app-activity', function (Request $request) {
    $values = $request->validate(['count' => 'required|integer|min:1|max:12']);
    $owner = $request->user();
    abort_unless($owner && $owner->email === 'owner@browser.example.test', 403);
    $device = Device::where('serial_no', 'BROWSER-SIMULATOR-1')
        ->where('user_id', $owner->id)->firstOrFail();
    $ids = [];
    for ($index = 1; $index <= $values['count']; $index++) {
        $notice = new DeviceStatusChangedActivity($device, 'online', 'fixture status '.$index);
        $notice->id = (string) Str::uuid();
        $owner->notify($notice);
        $ids[] = $notice->id;
    }

    return response()->json(['ids' => $ids], 201);
})->middleware(['web', 'auth', 'verified']);

// Loading-page QA uses only these tagged rows behind the disposable-database guards above.
$loadingSerials = ['BROWSER-LOADING-EMPTY', 'BROWSER-LOADING-SPARSE', 'BROWSER-LOADING-DENSE'];
$loadingOwner = static function (Request $request) {
    abort_unless($request->user() && $request->user()->email === 'owner@browser.example.test', 403);

    return $request->user();
};
Route::post('/__browser-fixtures/device-loading',
    static function (Request $request) use ($loadingOwner, $loadingSerials) {
        $owner = $loadingOwner($request);
        abort_if(Device::whereIn('serial_no', $loadingSerials)->exists(), 409);
        $source = Device::where('serial_no', 'BROWSER-SIMULATOR-1')->where('user_id', $owner->id)->firstOrFail();
        DB::transaction(static function () use ($source) {
            foreach (['empty' => 0, 'sparse' => 3, 'dense' => 9005] as $kind => $count) {
                $attributes = $source->getAttributes();
                unset($attributes['id']);
                $attributes['serial_no'] = 'BROWSER-LOADING-'.strtoupper($kind);
                $attributes['name'] = 'Loading '.$kind.' fixture';
                DB::table($source->getTable())->insert($attributes);
                DB::table((new SolarTrackerRemoteControl)->getTable())->insert([
                    'serial_no' => $attributes['serial_no'], 'mode' => 1, 'motor_speed' => 30,
                ]);
                $rows = [];
                for ($index = 0; $index < $count; $index++) {
                    $stamp = now()->startOfMinute()->subHour()->subSeconds(intdiv($count - 1 - $index, 2) * 15)->format('Y-m-d H:i:s');
                    $rows[] = ['serial_no' => $attributes['serial_no'], 'created_at' => $stamp, 'updated_at' => $stamp,
                        'data' => json_encode(['temp' => 20, 'ps1' => $index, 'ps2' => null, 'pds' => 0, 'cts' => 0,
                            'motor_speed' => 0, 'state' => 'solar-track', 'firmware_version' => '001.020', 'config_version' => '0'], JSON_THROW_ON_ERROR)];
                    if (count($rows) === 100) {
                        DB::table('device_logs')->insert($rows);
                        $rows = [];
                    }
                }
                if ($rows) {
                    DB::table('device_logs')->insert($rows);
                }
            }
        });

        return response()->json(['created' => true], 201);
    })->middleware(['web', 'auth', 'verified']);
Route::get('/__browser-fixtures/device-loading',
    static function (Request $request) use ($loadingOwner, $loadingSerials) {
        $owner = $loadingOwner($request);
        $devices = Device::whereIn('serial_no', $loadingSerials)->where('user_id', $owner->id)->orderBy('id')->get()
            ->map(static fn ($device) => ['id' => $device->id, 'name' => $device->name, 'serial' => $device->serial_no,
                'readings' => DeviceLog::where('serial_no', $device->serial_no)->count()])->all();

        return response()->json(['principal' => $owner->email, 'devices' => $devices,
            'command_hash' => hash('sha256', json_encode(SolarTrackerRemoteControl::orderBy('id')->get()->toArray(), JSON_THROW_ON_ERROR)),
            'counts' => ['logs' => DeviceLog::count(), 'devices' => Device::count(),
                'notifications' => DB::table('notifications')->count()]]);
    })->middleware(['web', 'auth', 'verified']);
Route::delete('/__browser-fixtures/device-loading',
    static function (Request $request) use ($loadingOwner, $loadingSerials) {
        $owner = $loadingOwner($request);
        $owned = Device::whereIn('serial_no', $loadingSerials)->where('user_id', $owner->id)->pluck('serial_no')->all();
        DB::transaction(static function () use ($owned, $owner) {
            DB::table('device_logs')->whereIn('serial_no', $owned)->delete();
            DB::table('solar_tracker_remote_controls')->whereIn('serial_no', $owned)->delete();
            DB::table('devices')->whereIn('serial_no', $owned)->where('user_id', $owner->id)->delete();
        });

        return response()->noContent();
    })->middleware(['web', 'auth', 'verified']);

return $app;
