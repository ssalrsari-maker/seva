# Seva

Seva is a local emergency-assistance web app with a citizen dashboard and an admin console.

## Run locally

Requirements: Python 3 and a running MySQL server. Run these commands from the project folder.

1. Create the database by running `database/schema.sql` in MySQL Workbench, or from PowerShell:

   ```powershell
   Get-Content database\schema.sql | mysql -u root -p
   ```

2. Create and activate a virtual environment, then install the packages:

   ```powershell
   python -m venv .venv
   .\.venv\Scripts\Activate.ps1
   python -m pip install -r requirements.txt
   ```

3. Start the server from the project folder:

   ```powershell
   python backend\server.py
   ```

4. Open:
   - Dashboard: <http://localhost:8001>
   - Admin console: <http://localhost:8001/admin>

The server creates any missing tables when it starts. Configure MySQL with the `SEVA_DB_HOST`, `SEVA_DB_NAME`, `SEVA_DB_USER`, and `SEVA_DB_PASSWORD` environment variables. Defaults are `localhost`, `seva`, `root`, and `1234`.

The one-time login code is printed in the server terminal. The dashboard uses OpenStreetMap tiles and connects to a WebSocket at `/ws` on the same port (`8001`) for live emergency pins and status updates. Keep port `8001` available. Nearby services use OpenStreetMap when available and show sample locations if the service cannot be reached.
