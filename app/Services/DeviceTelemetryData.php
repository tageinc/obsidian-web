<?php

namespace App\Services;

use App\Models\Api\DeviceLog;
use App\Models\Device;

/** Authorized consumers can read status without querying or materializing history. */
class DeviceTelemetryData
{
    public function forDevice(Device $device): array
    {
        $status = $this->statusForDevice($device);

        return [
            'status' => $status['status'],
            'graph' => $this->historyForDevice($device)['graph'],
            'latest_reading' => $status['latest_reading'],
        ];
    }

    public function statusForDevice(Device $device): array
    {
        $latest = DeviceLog::where('serial_no', $device->serial_no)
            ->whereNotNull('updated_at')
            ->orderByDesc('updated_at')->orderByDesc('id')
            ->first(['id', 'updated_at', 'data']);

        return $this->statusSnapshot($latest);
    }

    public function historyForDevice(Device $device): array
    {
        return ['graph' => app(SolarTrackerGraphData::class)->forSerial($device->serial_no)];
    }

    /** Explicit unloaded section values, not a successful empty telemetry read. */
    public function unloaded(): array
    {
        return $this->statusSnapshot(null) + [
            'graph' => [
                'timezone' => SolarTrackerGraphData::TIMEZONE,
                'date_time_format' => SolarTrackerGraphData::DISPLAY_FORMAT,
                'points' => [],
            ],
        ];
    }

    private function statusSnapshot(?DeviceLog $latest): array
    {
        $data = $latest ? ($latest->data ?? []) : [];
        $recordedAt = $latest ? $latest->updated_at->copy()->timezone(SolarTrackerGraphData::TIMEZONE) : null;
        $reading = static fn ($value) => $value === null ? null : (float) $value;

        return [
            'status' => [
                'State' => $latest ? $latest->state : null,
                'PS1' => $reading($latest ? $latest->ps1 : null),
                'PS Average' => $reading($latest ? $latest->ps_avg : null),
                'Motor Speed' => $reading($latest ? $latest->motor_speed : null),
                'CTS' => $latest ? $latest->cts : null,
                'CTS state' => DeviceTelemetryValues::ctsState($latest ? $latest->cts : null),
                'Updated' => $recordedAt ? $recordedAt->format('F j, Y, g:i A T') : 'N/A',
                'PS2' => $reading($latest ? $latest->ps2 : null),
                'PDS' => $reading($latest ? $latest->pds : null),
                'Temperature (°C)' => $reading($latest ? $latest->temp : null),
                'Temperature (°F)' => DeviceTelemetryValues::celsiusToFahrenheit($latest ? $latest->temp : null),
                'Firmware version' => $this->softwareIdentifier($data['firmware_version'] ?? null),
                'Config version' => $this->softwareIdentifier($data['config_version'] ?? null),
                'Prefix' => $this->softwareIdentifier($data['prefix'] ?? null),
                'Configuration OTA' => app(ConfigurationTelemetry::class)->fromReading($data),
            ],
            'latest_reading' => $latest ? [
                'id' => $latest->id,
                'timestamp' => $recordedAt->toIso8601String(),
                'epoch_ms' => $recordedAt->valueOf(),
            ] : null,
        ];
    }

    private function softwareIdentifier($value)
    {
        return is_int($value) || is_float($value) || (is_string($value) && trim($value) !== '')
            ? $value : null;
    }
}
