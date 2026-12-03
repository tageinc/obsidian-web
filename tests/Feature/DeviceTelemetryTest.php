<?php

namespace Tests\Feature;

use App\Models\Api\DeviceLog;
use App\Models\ApiToken;
use App\Models\Device;
use App\Models\ExternalApiKey;
use App\Models\SolarTrackerRemoteControl;
use App\Models\User;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\DB;
use Tests\Concerns\UsesFrontendManifest;
use Tests\TestCase;

class DeviceTelemetryTest extends TestCase
{
    use RefreshDatabase;
    use UsesFrontendManifest;

    private User $owner;

    private User $developer;

    private Device $device;

    protected function setUp(): void
    {
        parent::setUp();
        $this->useFrontendManifest();
        $this->owner = User::factory()->create();
        $this->developer = User::factory()->create(['email' => 'telemetry-developer@example.test']);
        config(['app.developer_email' => $this->developer->email, 'frontend.vue3.view_device' => true]);
        $this->device = Device::factory()->create([
            'user_id' => $this->owner->id, 'serial_no' => 'LIVE-SIMULATOR',
        ]);
    }

    public function test_browser_external_and_initial_page_share_the_latest_snapshot_without_side_effects(): void
    {
        $first = $this->reading('2026-09-25 17:00:00', ['temp' => 20]);
        $latest = $this->reading('2026-09-25 18:00:00', [
            'data' => [
                'temp' => 31.5, 'ps1' => 18, 'ps2' => 19, 'ps_avg' => null, 'pds' => -1,
                'cts' => 4, 'state' => 'tracking', 'motor_speed' => -20,
                'firmware_version' => '001.020', 'config_version' => '0', 'prefix' => '001',
                'extension' => ['private_value' => 'not-for-the-overview'],
            ],
        ]);
        DeviceLog::factory()->create(['serial_no' => 'OTHER-SIMULATOR', 'temp' => 999]);
        $control = SolarTrackerRemoteControl::create([
            'serial_no' => $this->device->serial_no, 'mode' => 1, 'motor_speed' => 30,
        ]);
        $beforeDevice = $this->device->fresh()->getAttributes();
        $beforeControl = $control->fresh()->getAttributes();
        $beforeReading = $latest->fresh()->getAttributes();
        $beforeCount = DeviceLog::count();

        $browser = $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk();
        $browser->assertJsonPath('status.State', 'tracking')
            ->assertJsonPath('status.PS Average', null)
            ->assertJsonPath('status.PDS', -1)
            ->assertJsonPath('status.Temperature (°C)', 31.5)
            ->assertJsonPath('status.Temperature (°F)', 88.7)
            ->assertJsonPath('graph.points.1.temp_f', 88.7)
            ->assertJsonPath('status.CTS', 4)
            ->assertJsonPath('status.CTS state', null)
            ->assertJsonPath('status.Motor Speed', -20)
            ->assertJsonPath('status.Firmware version', '001.020')
            ->assertJsonPath('status.Config version', '0')
            ->assertJsonPath('status.Prefix', '001')
            ->assertJsonPath('status.Updated', 'September 25, 2026, 11:00 AM PDT')
            ->assertJsonPath('latest_reading.id', $latest->id)
            ->assertJsonPath('latest_reading.timestamp', '2026-09-25T11:00:00-07:00')
            ->assertJsonPath('latest_reading.epoch_ms', 1790359200000);
        $this->assertSame([$first->id, $latest->id], array_column($browser->json('graph.points'), 'id'));
        $this->assertStringContainsString('no-store', $browser->headers->get('Cache-Control'));
        $this->get('/devices/'.$this->device->id)->assertOk()->assertViewHas('telemetry', fn ($shell) => $shell['graph']['points'] === [] && $shell['latest_reading'] === null && $shell['status']['Updated'] === 'N/A');

        [, $secret] = ExternalApiKey::issue($this->developer, 'Snapshot test', null);
        $external = $this->bearer($secret)->getJson($this->externalUrl())->assertOk();
        $this->assertSame($browser->json(), $external->json());
        $this->assertSame(['status', 'graph', 'latest_reading'], array_keys($external->json()));
        $external->assertDontSee('user_id')->assertDontSee('private_value')->assertDontSee('not-for-the-overview');
        $this->assertSame($beforeDevice, $this->device->fresh()->getAttributes());
        $this->assertSame($beforeControl, $control->fresh()->getAttributes());
        $this->assertSame($beforeReading, $latest->fresh()->getAttributes());
        $this->assertSame($beforeCount, DeviceLog::count());
        $this->bearer($secret)->getJson('/api/external/v1')->assertJsonFragment([
            'GET /api/external/v1/devices/{id}/telemetry',
        ]);
    }

    public function test_later_requests_include_new_readings_duplicates_and_corrections(): void
    {
        $first = $this->reading('2026-09-25 18:00:00', ['temp' => 20]);
        $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('latest_reading.id', $first->id)->assertJsonCount(1, 'graph.points');
        $second = $this->reading('2026-09-25 18:00:00', ['temp' => 21]);
        $response = $this->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('latest_reading.id', $second->id)->assertJsonPath('status.Temperature (°C)', 21);
        $this->assertSame([$first->id, $second->id], array_column($response->json('graph.points'), 'id'));
        $this->assertSame($response->json('graph.points.0.epoch_ms'), $response->json('graph.points.1.epoch_ms'));
        $second->timestamps = false;
        $second->temp = null;
        $second->pds = 8;
        $second->save();
        $this->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('status.Temperature (°C)', null)->assertJsonPath('status.PDS', 8)
            ->assertJsonPath('graph.points.1.temp', null)->assertJsonPath('graph.points.1.pds', 8);
        $newest = $this->reading('2026-09-25 18:01:00', ['temp' => 22]);
        $this->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('latest_reading.id', $newest->id)->assertJsonPath('status.Temperature (°C)', 22)
            ->assertJsonCount(3, 'graph.points');
    }

    public function test_empty_and_missing_measurements_remain_distinct_from_zero(): void
    {
        $empty = $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('latest_reading', null)->assertJsonPath('graph.points', [])
            ->assertJsonPath('status.Updated', 'N/A');
        foreach ($empty->json('status') as $field => $value) {
            if ($field === 'Configuration OTA') {
                $this->assertSame(['downloaded' => null, 'applied' => null, 'persisted' => null, 'status' => null, 'error' => null], $value);
            } elseif ($field !== 'Updated') {
                $this->assertNull($value);
            }
        }
        $this->reading('2026-09-25 18:00:00', [
            'temp' => null, 'state' => null, 'cts' => null, 'ps_avg' => null, 'pds' => 0,
        ]);
        $this->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('status.Temperature (°C)', null)->assertJsonPath('status.State', null)
            ->assertJsonPath('status.CTS', null)->assertJsonPath('status.PS Average', null)
            ->assertJsonPath('status.PDS', 0);
        $this->assertDatabaseCount('solar_tracker_remote_controls', 0);
    }

    public function test_software_identifiers_follow_the_same_reading_and_preserve_missing_and_zero_values(): void
    {
        $this->reading('2026-09-25 18:00:00', [
            'data' => ['temp' => 20, 'firmware_version' => 'older-firmware', 'config_version' => 'older-config',
                'prefix' => 'older-prefix'],
        ]);
        [, $secret] = ExternalApiKey::issue($this->developer, 'Software versions test', null);
        $cases = [
            [['firmware_version' => '001.020', 'config_version' => '0', 'prefix' => '001'], '001.020', '0', '001'],
            [['firmware_version' => 43, 'config_version' => 0, 'prefix' => 0], 43, 0, 0],
            [['firmware_version' => 1.25, 'config_version' => 2.5, 'prefix' => 1.5], 1.25, 2.5, 1.5],
            [['firmware_version' => 'v1', 'config_version' => 'v0', 'prefix' => '0'], 'v1', 'v0', '0'],
            [['prefix' => ' Tracker A '], null, null, ' Tracker A '],
            [['firmware_version' => null, 'config_version' => null, 'prefix' => null], null, null, null],
            [[], null, null, null],
            [['firmware_version' => '', 'config_version' => '  ', 'prefix' => ''], null, null, null],
            [['prefix' => '  '], null, null, null],
            [['firmware_version' => ['version' => 'nested'], 'config_version' => false,
                'prefix' => ['value' => 'nested']], null, null, null],
            [['prefix' => false], null, null, null],
            [['prefix' => true], null, null, null],
        ];

        foreach ($cases as [$identifiers, $firmware, $configuration, $prefix]) {
            $data = array_merge(['temp' => 21], $identifiers);
            $latest = $this->reading('2026-09-25 18:00:00', ['data' => $data]);
            $beforeReading = $latest->fresh()->getAttributes();
            $beforeCount = DeviceLog::count();
            $browser = $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk()
                ->assertJsonPath('latest_reading.id', $latest->id)
                ->assertJsonPath('status.Firmware version', $firmware)
                ->assertJsonPath('status.Config version', $configuration)
                ->assertJsonPath('status.Prefix', $prefix)
                ->assertJsonPath('status.Temperature (°C)', 21);
            $this->get('/devices/'.$this->device->id)->assertOk()->assertViewHas('telemetry', fn ($shell) => $shell['graph']['points'] === [] && $shell['latest_reading'] === null && $shell['status']['Updated'] === 'N/A');
            $external = $this->bearer($secret)->getJson($this->externalUrl())->assertOk();
            $this->assertSame($browser->json(), $external->json());
            $this->assertSame($data, $latest->fresh()->data);
            $this->assertSame($beforeReading, $latest->fresh()->getAttributes());
            $this->assertSame($beforeCount, DeviceLog::count());
        }
        $this->assertDatabaseCount('solar_tracker_remote_controls', 0);
    }

    public function test_browser_external_and_graph_values_share_fahrenheit_and_cts_states(): void
    {
        [, $secret] = ExternalApiKey::issue($this->developer, 'Reading display test', null);
        $cases = [
            [0, 0, 32, 'Open'], ['26.1135', '1', 79.0043, 'Closed'],
            [-40, '0', -40, 'Open'], [100, 1, 212, 'Closed'],
            [null, null, null, null], ['', '', null, null],
            [false, false, null, null], ['invalid', 4, null, null],
        ];
        foreach ($cases as [$temperature, $cts, $fahrenheit, $state]) {
            $latest = $this->reading('2026-09-25 18:00:00', ['data' => ['temp' => $temperature, 'cts' => $cts]]);
            $browser = $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk()
                ->assertJsonPath('latest_reading.id', $latest->id)
                ->assertJsonPath('status.Temperature (°F)', $fahrenheit)
                ->assertJsonPath('status.CTS state', $state)
                ->assertJsonPath('status.CTS', $cts);
            $external = $this->bearer($secret)->getJson($this->externalUrl())->assertOk();
            $this->assertSame($browser->json(), $external->json());
            $points = $external->json('graph.points');
            $this->assertSame($fahrenheit, $points[count($points) - 1]['temp_f']);
            $graph = $this->bearer($secret)->getJson('/api/external/v1/devices/'.$this->device->id.'/data')->assertOk();
            $this->assertSame($points, $graph->json('graph.points'));
            $this->assertSame(['temp' => $temperature, 'cts' => $cts], $latest->fresh()->data);
        }
        $this->assertDatabaseCount('solar_tracker_remote_controls', 0);
    }

    public function test_snapshot_returns_the_latest_9000_in_chronological_order(): void
    {
        $start = CarbonImmutable::parse('2026-09-01T00:00:00Z');
        $rows = [];
        for ($index = 0; $index < 9001; $index++) {
            $timestamp = $start->addSeconds($index)->format('Y-m-d H:i:s');
            $rows[] = ['serial_no' => $this->device->serial_no, 'data' => json_encode(['temp' => $index]),
                'created_at' => $timestamp, 'updated_at' => $timestamp];
        }
        foreach (array_chunk($rows, 500) as $chunk) {
            DB::table('device_logs')->insert($chunk);
        }
        $response = $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk()
            ->assertJsonCount(9000, 'graph.points')->assertJsonPath('graph.points.0.temp', 1)
            ->assertJsonPath('graph.points.8999.temp', 9000)->assertJsonPath('status.Temperature (°C)', 9000);
        $this->assertSame($response->json('graph.points.8999.id'), $response->json('latest_reading.id'));
    }

    public function test_browser_refresh_requires_verified_ownership_or_developer_access(): void
    {
        $this->getJson($this->browserUrl())->assertUnauthorized();
        $this->actingAs(User::factory()->create())->getJson($this->browserUrl())->assertForbidden();
        $this->owner->forceFill(['email_verified_at' => null])->save();
        $this->actingAs($this->owner)->getJson($this->browserUrl())->assertForbidden();
        $this->actingAs($this->developer)->getJson($this->browserUrl())->assertOk();
        config(['app.developer_email' => '']);
        $this->getJson($this->browserUrl())->assertForbidden();
    }

    public function test_external_refresh_preserves_credential_separation_and_key_validation(): void
    {
        [$key, $secret] = ExternalApiKey::issue($this->developer, 'Snapshot test', null);
        $this->actingAs($this->developer)->getJson($this->externalUrl())->assertUnauthorized();
        $this->bearer(ApiToken::issue($this->developer))->getJson($this->externalUrl())->assertUnauthorized();
        $this->bearer($secret)->getJson($this->browserUrl())->assertUnauthorized();
        $this->bearer($secret.'x')->getJson($this->externalUrl())->assertUnauthorized();
        $key->forceFill(['expires_at' => now()->subSecond()])->save();
        $this->bearer($secret)->getJson($this->externalUrl())->assertUnauthorized();
        $key->forceFill(['expires_at' => null, 'revoked_at' => now()])->save();
        $this->bearer($secret)->getJson($this->externalUrl())->assertUnauthorized();
        $key->forceFill(['revoked_at' => null])->save();
        config(['app.developer_email' => '']);
        $this->bearer($secret)->getJson($this->externalUrl())->assertUnauthorized();
        config(['app.developer_email' => $this->developer->email]);
        $this->developer->forceFill(['email_verified_at' => null])->save();
        $this->bearer($secret)->getJson($this->externalUrl())->assertUnauthorized();
        [, $foreign] = ExternalApiKey::issue($this->owner, 'Wrong owner', null);
        $this->bearer($foreign)->getJson($this->externalUrl())->assertUnauthorized();
    }

    public function test_both_routes_return_not_found_for_missing_devices(): void
    {
        $this->actingAs($this->owner)->getJson('/devices/999999/telemetry')->assertNotFound();
        [, $secret] = ExternalApiKey::issue($this->developer, 'Snapshot test', null);
        $this->bearer($secret)->getJson('/api/external/v1/devices/999999/telemetry')->assertNotFound();
    }

    public function test_configuration_acknowledgements_are_latest_telemetry_only_and_preserve_storage_failure(): void
    {
        $new = ['release_id' => str_repeat('a', 64), 'prefix' => 'TEST', 'version' => '2', 'schema_version' => 1];
        $old = array_replace($new, ['release_id' => str_repeat('b', 64), 'version' => '1']);
        $ota = ['downloaded' => $new, 'applied' => $new, 'persisted' => $old,
            'status' => 'persistence_failed', 'error' => 'storage:write failed'];
        $this->reading('2026-09-25 19:00:00', ['data' => ['temp' => 20, 'config_version' => '2', 'config_ota' => $ota]]);
        $browser = $this->actingAs($this->owner)->getJson($this->browserUrl())->assertOk()
            ->assertJsonPath('status.Configuration OTA', $ota)->assertJsonPath('status.Config version', '2');
        [, $secret] = ExternalApiKey::issue($this->developer, 'OTA status', null);
        $this->assertSame($browser->json(), $this->bearer($secret)->getJson($this->externalUrl())->assertOk()->json());
        $this->reading('2026-09-25 20:00:00', ['data' => ['temp' => 21, 'config_version' => '0']]);
        $this->getJson($this->externalUrl())->assertOk()->assertJsonPath('status.Config version', '0')
            ->assertJsonPath('status.Firmware version', null)->assertJsonPath('status.Configuration OTA.persisted', null)
            ->assertJsonPath('status.Configuration OTA.applied', null)->assertJsonPath('status.Configuration OTA.status', null);
        $this->reading('2026-09-25 21:00:00', ['data' => ['temp' => 22, 'config_ota' => [
            'persisted' => ['version' => '2'], 'status' => ['success' => true], 'error' => false,
        ]]]);
        $this->getJson($this->externalUrl())->assertOk()->assertJsonPath('status.Configuration OTA.persisted', null)
            ->assertJsonPath('status.Configuration OTA.status', null)->assertJsonPath('status.Configuration OTA.error', null);
    }

    private function reading(string $timestamp, array $values = []): DeviceLog
    {
        return DeviceLog::factory()->create(array_merge([
            'serial_no' => $this->device->serial_no, 'updated_at' => $timestamp, 'created_at' => $timestamp,
        ], $values));
    }

    private function browserUrl(): string
    {
        return '/devices/'.$this->device->id.'/telemetry';
    }

    private function externalUrl(): string
    {
        return '/api/external/v1/devices/'.$this->device->id.'/telemetry';
    }

    private function bearer(string $token): self
    {
        Auth::forgetGuards();

        return $this->withHeader('Authorization', 'Bearer '.$token);
    }
}
