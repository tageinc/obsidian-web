<?php

namespace Tests\Feature;

use App\Models\Api\DeviceLog;
use App\Models\Device;
use App\Models\User;
use App\Services\SolarTrackerGraphData;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\Concerns\UsesFrontendManifest;
use Tests\TestCase;

class DeviceLegacySensorDisplayTest extends TestCase
{
    use RefreshDatabase;
    use UsesFrontendManifest;

    private Device $device;

    protected function setUp(): void
    {
        parent::setUp();
        $this->useFrontendManifest();
        config(['frontend.vue3.view_device' => false]);
        $owner = User::factory()->create();
        $this->device = Device::factory()->create(['user_id' => $owner->id]);
        $this->actingAs($owner);
        $this->mock(SolarTrackerGraphData::class)->shouldNotReceive('forSerial');
    }

    private function loadedStatus()
    {
        $this->get('/devices/'.$this->device->id)->assertOk()
            ->assertSee('Loading latest reading…')->assertSee('Loading history…')
            ->assertSee('data-status-section', false)->assertSee('js/device-telemetry.js')
            ->assertSee('DeviceTelemetry.render', false)
            ->assertSee(json_encode(route('devices.telemetry', $this->device->id)), false)
            ->assertDontSee('SolarTrackerGraph.render(', false)->assertDontSee('°C')
            ->assertViewMissing('legacyReadings')
            ->assertViewHas('telemetry', fn ($value) => $value['graph']['points'] === []
                && $value['latest_reading'] === null && $value['status']['Updated'] === 'N/A');

        $response = $this->getJson('/devices/'.$this->device->id.'/telemetry?section=status')->assertOk();
        $this->assertSame(['status', 'latest_reading'], array_keys($response->json()));
        $this->assertArrayHasKey('Temperature (°C)', $response->json('status'));
        $this->assertStringContainsString('no-store', $response->headers->get('Cache-Control'));

        return $response;
    }

    public function test_legacy_status_displays_fahrenheit_and_open_without_changing_source_values(): void
    {
        $reading = DeviceLog::factory()->create([
            'serial_no' => $this->device->serial_no, 'temp' => 26.1135, 'cts' => 0,
        ]);
        $before = $reading->fresh()->getAttributes();

        $this->loadedStatus()->assertJsonPath('status.Temperature (°F)', 79.0043)
            ->assertJsonPath('status.CTS', 0)->assertJsonPath('status.CTS state', 'Open')
            ->assertJsonPath('latest_reading.id', $reading->id);
        $this->assertSame($before, $reading->fresh()->getAttributes());
    }

    public function test_legacy_status_displays_zero_celsius_as_32_fahrenheit_and_one_as_closed(): void
    {
        $reading = DeviceLog::factory()->create([
            'serial_no' => $this->device->serial_no, 'temp' => 0, 'cts' => '1',
        ]);
        $before = $reading->fresh()->getAttributes();

        $this->loadedStatus()->assertJsonPath('status.Temperature (°F)', 32)
            ->assertJsonPath('status.CTS', '1')->assertJsonPath('status.CTS state', 'Closed')
            ->assertJsonPath('latest_reading.id', $reading->id);
        $this->assertSame($before, $reading->fresh()->getAttributes());
    }

    public function test_legacy_missing_values_are_not_converted_to_a_false_open_or_32_degrees(): void
    {
        $reading = DeviceLog::factory()->create([
            'serial_no' => $this->device->serial_no, 'temp' => null, 'cts' => null,
        ]);
        $before = $reading->fresh()->getAttributes();

        $this->assertMissingSensorStatus()->assertJsonPath('latest_reading.id', $reading->id);
        $this->assertSame($before, $reading->fresh()->getAttributes());
    }

    public function test_legacy_empty_device_does_not_display_a_false_open_or_32_degrees(): void
    {
        $this->assertMissingSensorStatus()->assertJsonPath('latest_reading', null)
            ->assertJsonPath('status.Updated', 'N/A');
        $this->assertDatabaseCount('device_logs', 0);
    }

    public function test_legacy_unknown_cts_stays_raw_and_malformed_temperature_remains_unavailable(): void
    {
        $reading = DeviceLog::factory()->create([
            'serial_no' => $this->device->serial_no, 'temp' => 'not-a-number', 'cts' => 2,
        ]);
        $before = $reading->fresh()->getAttributes();

        $this->loadedStatus()->assertJsonPath('status.Temperature (°F)', null)
            ->assertJsonPath('status.CTS', 2)->assertJsonPath('status.CTS state', null)
            ->assertJsonPath('latest_reading.id', $reading->id);
        $this->assertSame($before, $reading->fresh()->getAttributes());
    }

    private function assertMissingSensorStatus()
    {
        return $this->loadedStatus()->assertJsonPath('status.Temperature (°F)', null)
            ->assertJsonPath('status.CTS', null)->assertJsonPath('status.CTS state', null);
    }
}
