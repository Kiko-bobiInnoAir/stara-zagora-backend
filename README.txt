Stara Zagora Speech – WebSocket diagnostic patch

Replace the existing server.js with this server.js, commit it to the same GitHub repository, and deploy the latest commit on Render.

This patch does not change the upstream API URL, WebSocket URL, request queue, stops, arrivals, route logic, or Android endpoints.

It adds transport-level diagnostics for every WebSocket frame:
- lastFrameIsBinary / lastFrameBytes / lastFrameGzip
- framesReceived
- emptyVehicleFrames
- nonEmptyVehicleFrames
- lastNonEmptyFrameAt / lastNonEmptyVehicleCount

After deployment, open /vehicles/diagnostic. If vehiclesPayloadLength remains 0 and nonEmptyVehicleFrames remains 0, the upstream connection is delivering only empty vehicle snapshots to this server. If nonEmptyVehicleFrames increases but cityRows stays 0, the sampleRows and vehiclesPayloadSample fields will show the actual row shape to fix next.

Local validation: node --check passed. Render deployment and live upstream behavior have not been independently verified by this patch.
