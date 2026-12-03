<?php

namespace App\Http\Controllers;

use App\Models\Device;
use App\Services\DeviceTelemetryData;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Validator;

class DeviceTelemetryController extends Controller
{
    public function __invoke(Request $request, $id)
    {
        $device = Device::findOrFail($id);
        $user = $request->user();
        abort_unless($user && (
            (int) $user->id === (int) $device->user_id || $user->isDeveloper()
        ), 403);

        // Validate the actual query enum, before global string trimming can normalize an invalid section.
        parse_str($request->getQueryString() ?? '', $query);
        $values = Validator::make($query, [
            'section' => 'sometimes|required|string|in:status,history',
        ])->validate();
        $telemetry = app(DeviceTelemetryData::class);
        $payload = match ($values['section'] ?? null) {
            'status' => $telemetry->statusForDevice($device),
            'history' => $telemetry->historyForDevice($device),
            default => $telemetry->forDevice($device),
        };

        return response()->json($payload, 200, [
            'Cache-Control' => 'private, no-store, max-age=0',
            'X-Content-Type-Options' => 'nosniff',
        ]);
    }
}
