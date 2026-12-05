# Warehouse backend selection

`server.js` starts the existing PostgreSQL app unless the private service-user file `~/.config/warehouse-d1.env` selects `WAREHOUSE_BACKEND=d1`. The D1 backend requires the Worker URL and token, a private persistent pending-file path, `PORT=5000`, and `WAREHOUSE_TRUSTED_PROXY_HOST=192.168.11.156`. The file must be owned by the service user and mode 0600. Trusted proxy mode assumes the existing Nginx Basic authentication remains in place and the Node server binds only to loopback; local processes can bypass Nginx. Do not expose the Node port to the LAN.

For a rollback before D1 accepts writes, stop all clients, remove or disable the private selection file, and restart the existing PM2 process. Once D1 has accepted writes, preserve D1 and pending operation state, fence all writers, and reconcile every accepted operation back to PostgreSQL before enabling the old app. A code rollback alone loses those writes.

The trial supports stock, bundles and reports. Creating items and editing prices require the separately protected catalog administration interface, which is not yet available. Keep the website Worker and D1 schema consistent with the packaged client.
