<?php

namespace Tests\Feature;

use App\Models\Api\DeviceLog;
use App\Models\Device;
use App\Models\ExternalApiKey;
use App\Models\SolarTrackerRemoteControl;
use App\Models\User;
use App\Services\SolarTrackerGraphData;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\DB;
use Tests\Concerns\UsesFrontendManifest;
use Tests\TestCase;

class DevicePageLoadingTest extends TestCase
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
        $this->developer = User::factory()->create(['email' => 'split-developer@example.test']);
        $this->device = Device::factory()->create(['user_id' => $this->owner->id, 'serial_no' => 'SPLIT-FIXTURE']);
        config(['app.developer_email' => $this->developer->email, 'frontend.vue3.view_device' => true,
            'frontend.vue3.workspace' => true, 'frontend.vue3.profile' => true,
            'frontend.vue3.device_edit' => true, 'frontend.vue3.dashboard' => true]);
    }

    private function url(): string
    {
        return '/devices/'.$this->device->id.'/telemetry';
    }

    private function reading(string $stamp, array $data): DeviceLog
    {
        return DeviceLog::factory()->create(['serial_no' => $this->device->serial_no,
            'created_at' => $stamp, 'updated_at' => $stamp, 'data' => $data]);
    }

    public function test_document_workspace_modal_and_fallback_are_lightweight_even_if_graph_construction_fails(): void
    {
        $this->reading('2026-12-02 22:00:00', ['temp' => 20]);
        $this->mock(SolarTrackerGraphData::class)->shouldNotReceive('forSerial');
        $queries = [];
        DB::listen(function ($query) use (&$queries) {
            $queries[] = $query->sql;
        });
        $this->actingAs($this->owner);
        $url = '/devices/'.$this->device->id;
        $this->get($url)->assertOk()->assertViewHas('telemetry', function ($value) {
            return $value['graph']['points'] === [] && $value['latest_reading'] === null
                && $value['status']['Updated'] === 'N/A';
        })->assertSee('"telemetryLoaded":false', false);
        foreach (['X-Obsidian-Page', 'X-Obsidian-Modal'] as $header) {
            $this->getJson($url, [$header => '1'])->assertOk()
                ->assertJsonPath('page', 'view-device')->assertJsonPath('props.telemetryLoaded', false)
                ->assertJsonPath('props.points', [])->assertJsonPath('props.status.Updated', 'N/A')
                ->assertJsonPath('props.links.telemetry', url($this->url()));
        }
        config(['frontend.vue3.view_device' => false]);
        $this->get($url)->assertOk()->assertSee('data-status-section', false)
            ->assertSee('Loading latest reading…')->assertSee('Loading history…')
            ->assertSee('js/device-telemetry.js')->assertDontSee('SolarTrackerGraph.render(', false);
        $this->assertSame([], array_values(array_filter($queries, fn ($sql) => str_contains($sql, 'device_logs'))));
    }

    public function test_status_is_bounded_and_chooses_the_maximum_timestamp_and_id_without_history(): void
    {
        $this->reading('2026-12-02 21:00:00', ['temp' => 10]);
        $tie = $this->reading('2026-12-02 22:00:00', ['temp' => 20]);
        $latest = $this->reading('2026-12-02 22:00:00', ['temp' => 0, 'cts' => 0, 'ps1' => 0,
            'firmware_version' => '001.020', 'config_version' => '0', 'prefix' => '002']);
        $this->reading('2026-12-01 22:00:00', ['temp' => 99]);
        DB::table('device_logs')->insert(['serial_no' => $this->device->serial_no,
            'data' => json_encode(['temp' => 999]), 'created_at' => null, 'updated_at' => null]);
        DeviceLog::factory()->create(['serial_no' => 'OTHER-OWNER-DEVICE', 'temp' => 888]);
        $this->mock(SolarTrackerGraphData::class)->shouldNotReceive('forSerial');
        $queries = [];
        DB::listen(function ($query) use (&$queries) {
            if (str_contains($query->sql, 'device_logs')) {
                $queries[] = strtolower($query->sql);
            }
        });
        $response = $this->actingAs($this->owner)->getJson($this->url().'?section=status')->assertOk()
            ->assertJsonPath('latest_reading.id', $latest->id)
            ->assertJsonPath('latest_reading.timestamp', '2026-12-02T14:00:00-08:00')
            ->assertJsonPath('status.Updated', 'December 2, 2026, 2:00 PM PST')
            ->assertJsonPath('status.Temperature (°C)', 0)->assertJsonPath('status.Temperature (°F)', 32)
            ->assertJsonPath('status.CTS state', 'Open')->assertJsonPath('status.Config version', '0');
        $this->assertSame(['status', 'latest_reading'], array_keys($response->json()));
        $this->assertCount(1, $queries);
        $this->assertStringContainsString('limit 1', $queries[0]);
        $this->assertMatchesRegularExpression('/order by.*updated_at.*desc.*id.*desc/', $queries[0]);
        $this->assertGreaterThan($tie->id, $latest->id);
    }

    public function test_split_browser_and_external_reads_compose_the_unchanged_combined_contract_without_mutations(): void
    {
        $first = $this->reading('2026-12-02 22:00:00', ['temp' => null, 'ps2' => null, 'cts' => null]);
        $identity = ['release_id' => str_repeat('b', 64), 'prefix' => '002', 'version' => '0', 'schema_version' => 1];
        $latest = $this->reading('2026-12-02 22:00:00', ['temp' => -40, 'ps1' => 0,
            'firmware_version' => '001', 'config_version' => '0', 'config_ota' => ['persisted' => $identity]]);
        $control = SolarTrackerRemoteControl::create(['serial_no' => $this->device->serial_no, 'mode' => 1, 'motor_speed' => 30]);
        $before = [$this->device->fresh()->getAttributes(), $latest->fresh()->getAttributes(),
            $control->fresh()->getAttributes(), DeviceLog::count(), DB::table('notifications')->count()];
        $this->actingAs($this->owner);
        $status = $this->getJson($this->url().'?section=status')->assertOk()->json();
        $historyResponse = $this->getJson($this->url().'?section=history')->assertOk();
        $history = $historyResponse->json();
        $this->assertSame(['graph'], array_keys($history));
        $this->assertSame([$first->id, $latest->id], array_column($history['graph']['points'], 'id'));
        $this->assertNull($history['graph']['points'][0]['temp']);
        $this->assertSame(-40, $status['status']['Temperature (°F)']);
        $this->assertSame($identity, $status['status']['Configuration OTA']['persisted']);
        $combined = $this->getJson($this->url())->assertOk()->json();
        $this->assertSame(['status' => $status['status'], 'graph' => $history['graph'], 'latest_reading' => $status['latest_reading']], $combined);
        [, $secret] = ExternalApiKey::issue($this->developer, 'Split read fixture', null);
        Auth::forgetGuards();
        $this->withHeader('Authorization', 'Bearer '.$secret);
        foreach (['status' => $status, 'history' => $history, '' => $combined] as $section => $expected) {
            $response = $this->getJson('/api/external/v1/devices/'.$this->device->id.'/telemetry'.($section ? '?section='.$section : ''))->assertOk();
            $this->assertSame($expected, $response->json());
            $this->assertStringContainsString('private', $response->headers->get('Cache-Control'));
            $this->assertStringContainsString('no-store', $response->headers->get('Cache-Control'));
            $response->assertHeader('X-Content-Type-Options', 'nosniff')->assertDontSee('user_id');
        }
        $this->getJson('/api/external/v1')->assertJsonFragment(['GET /api/external/v1/devices/{id}/telemetry']);
        $this->assertSame($before, [$this->device->fresh()->getAttributes(), $latest->fresh()->getAttributes(),
            $control->fresh()->getAttributes(), DeviceLog::count(), DB::table('notifications')->count()]);
    }

    public function test_empty_split_reads_validation_and_browser_access_remain_safe(): void
    {
        foreach (['status', 'history'] as $section) {
            $this->getJson($this->url().'?section='.$section)->assertUnauthorized();
        }
        $this->actingAs(User::factory()->create());
        foreach (['status', 'history'] as $section) {
            $this->getJson($this->url().'?section='.$section)->assertForbidden();
        }
        $this->actingAs($this->owner)->getJson($this->url().'?section=status')->assertOk()
            ->assertJsonPath('latest_reading', null)->assertJsonPath('status.Updated', 'N/A')
            ->assertJsonPath('status.Temperature (°C)', null);
        $this->getJson($this->url().'?section=history')->assertOk()->assertJsonPath('graph.points', []);
        foreach (['', 'unknown', 'STATUS', 'status%20', '0'] as $bad) {
            $this->getJson($this->url().'?section='.$bad)->assertUnprocessable()->assertJsonValidationErrors('section');
        }
        $this->getJson($this->url().'?section[]=status')->assertUnprocessable()->assertJsonValidationErrors('section');
        $this->actingAs($this->developer)->getJson($this->url().'?section=status')->assertOk();
        config(['app.developer_email' => '']);
        $this->getJson($this->url().'?section=history')->assertForbidden();
    }

    public function test_history_alone_keeps_the_latest_9000_readings_and_duplicate_order(): void
    {
        $rows = [];
        for ($index = 0; $index < 9005; $index++) {
            $rows[] = [
                'serial_no' => $this->device->serial_no, 'data' => json_encode(['ps1' => $index]),
                'created_at' => '2026-12-02 22:00:00', 'updated_at' => '2026-12-02 22:00:00',
            ];
        }
        foreach (array_chunk($rows, 500) as $chunk) {
            DB::table('device_logs')->insert($chunk);
        }
        $response = $this->actingAs($this->owner)->getJson($this->url().'?section=history')->assertOk()
            ->assertJsonCount(9000, 'graph.points')->assertJsonPath('graph.points.0.ps1', 5)
            ->assertJsonPath('graph.points.8999.ps1', 9004);
        $points = $response->json('graph.points');
        $this->assertGreaterThan($points[0]['id'], $points[8999]['id']);
        $this->assertSame($points[0]['epoch_ms'], $points[8999]['epoch_ms']);
    }
}
