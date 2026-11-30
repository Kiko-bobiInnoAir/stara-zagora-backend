STARA ZAGORA BACKEND — WEBSOCKET PAYLOAD DIAGNOSTIC PATCH

This patch is based on the current City Vehicles Only backend ZIP. It does not change the WebSocket URL, upstream API, request queue, vehicle filtering, or GPS logic.

It adds diagnostic fields to GET /vehicles/diagnostic:
- vehiclesPayloadType / vehiclesPayloadIsArray
- vehiclesPayloadKeys / vehiclesPayloadLength
- vehiclesPayloadSample (first 3 raw entries, capped at 12 KB)

Purpose: capture the exact shape of the upstream `vehicles` field because the live diagnostic currently reports parsedRows=0 despite receiving WebSocket messages. The next code change can then parse the actual payload instead of guessing.

Replace server.js in GitHub with this file, commit, and wait for Render deploy. Then open:
https://stara-zagora-backend.onrender.com/vehicles/diagnostic

Send the complete JSON response. This is a temporary diagnostic patch; it does not claim to have fixed vehicle extraction yet.
