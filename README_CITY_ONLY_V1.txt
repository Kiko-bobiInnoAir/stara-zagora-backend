STARA ZAGORA SPEECH — CITY-ONLY VEHICLE FIX

Scope of V1:
- City buses only
- Trolleybuses only
- Existing stops and arrivals remain unchanged
- No BDZ trains

Changes in server.js:
1. Keeps the existing LiveTransport API and WebSocket URLs.
2. Adds browser-origin headers to the existing WebSocket connection:
   Origin: https://livetransport.eu
   Referer: https://livetransport.eu/
3. Uses the supplied LiveTransport /models catalogue to identify city fleet IDs:
   3/* = buses (274 model entries)
   11/* = trolleybuses (22 model entries)
   2/* = railway vehicles (excluded)
4. /vehicles returns only IDs beginning with 3/ or 11/.
5. Diagnostic endpoint reports busVehicles and trolleybusVehicles separately.

No stops, arrivals, route, or Android code was changed.

Validation:
- node --check server.js passed.
- This is not yet verified against the live Render deployment. After deployment,
  check /vehicles/diagnostic and /vehicles. If upstream still sends an empty
  vehicles array, the new diagnostics will show that the upstream feed itself
  is not delivering vehicle rows to this connection.
