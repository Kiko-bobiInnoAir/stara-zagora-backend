StaraZagoraSpeech — City-only WebSocket parser patch

Replace the existing server.js with this server.js.

What changed:
- Handles WebSocket RawData delivered as Buffer, Buffer[], ArrayBuffer, or typed-array view.
- Decodes GZIP-compressed LiveTransport JSON frames (GZIP signature 1F 8B).
- Reads the confirmed LiveTransport v3 envelope directly from parsed.vehicles.
- Keeps only city fleet IDs 3/* (buses) and 11/* (trolleybuses).
- Retains GPS coordinates from tuple index 8.
- Adds diagnostics for binary frame flag, frame byte length, and GZIP signature.

What was not changed:
- API and WebSocket URLs.
- Stops, arrivals, request queue, 500 ms queue spacing, trip handling, routes, or Android endpoints.

Validation performed:
- node --check server.js passed.
- The supplied GZIP Base64 frame decoded to LiveTransport v3 JSON.
- Test result from that exact frame: 139 total rows; 45 buses (3/*); 10 trolleybuses (11/*); 84 BDZ trains; all 55 city vehicles have GPS coordinates at tuple index 8.

Deploy this file to Render, then inspect /vehicles/diagnostic and /vehicles.
This local validation does not claim the Render deployment has been tested.
