#!/usr/bin/env python3
import json
import math
import sys
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

import requests
from aiohttp import WSMsgType, web

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))
from database.db_connection import DatabaseConnection

PORT = 8001
db = DatabaseConnection()
current_otp = None
pending_user = None
websocket_clients = set()


def json_default(obj):
    if isinstance(obj, (datetime, date)):
        return obj.strftime('%Y-%m-%d %H:%M:%S')
    if isinstance(obj, Decimal):
        return float(obj)
    return str(obj)


def json_response(data, status=200):
    return web.Response(
        text=json.dumps(data, default=json_default),
        status=status,
        content_type='application/json',
        charset='utf-8'
    )


@web.middleware
async def common_headers(request, handler):
    response = await handler(request)
    if not response.prepared:
        response.headers['Access-Control-Allow-Origin'] = '*'
        response.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS'
        response.headers['Access-Control-Allow-Headers'] = 'Content-Type'
        response.headers['Cache-Control'] = 'no-store'
    return response


def distance_km(lat1, lon1, lat2, lon2):
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2) ** 2
    return round(6371.0 * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a)), 2)


def fetch_nearby_services(lat=None, lng=None):
    if lat not in (None, '') and lng not in (None, ''):
        try:
            flat, flng = float(lat), float(lng)
            query = f'[out:json][timeout:4];node["amenity"~"hospital|clinic|police|fire_station"](around:5000,{flat},{flng});out body 6;'
            response = requests.post(
                'https://overpass-api.de/api/interpreter',
                data={'data': query},
                timeout=4
            )
            if response.status_code == 200:
                services = []
                for element in response.json().get('elements', []):
                    tags = element.get('tags', {})
                    if not tags.get('name'):
                        continue
                    amenity = tags.get('amenity', 'hospital')
                    services.append({
                        'name': tags['name'],
                        'type': amenity.replace('_', ' ').title(),
                        'address': tags.get('addr:street') or tags.get('addr:city') or 'OpenStreetMap Verified',
                        'phone': tags.get('phone') or ('108' if amenity == 'hospital' else '112'),
                        'distance': distance_km(flat, flng, element['lat'], element['lon'])
                    })
                if services:
                    return sorted(services, key=lambda service: service['distance'])[:5]
        except Exception:
            pass

    return [
        {'name': 'Bowring & Lady Curzon Hospital', 'type': 'Hospital', 'address': 'Shivaji Nagar, Bengaluru', 'phone': '108', 'distance': 1.2},
        {'name': 'Cubbon Park Police Station', 'type': 'Police', 'address': 'Kasturba Road, Bengaluru', 'phone': '100', 'distance': 0.8},
        {'name': 'High Grounds Fire Station', 'type': 'Fire Station', 'address': 'Sankey Road, Bengaluru', 'phone': '101', 'distance': 1.5}
    ]


async def broadcast_websocket_event(event_type, data):
    message = json.dumps({'type': event_type, 'data': data}, default=json_default)
    for client in tuple(websocket_clients):
        if client.closed:
            websocket_clients.discard(client)
            continue
        try:
            await client.send_str(message)
        except (ConnectionError, RuntimeError) as error:
            print(f'[WEBSOCKET] Removing closed client: {error}', flush=True)
            websocket_clients.discard(client)


async def websocket_handler(request):
    origin = request.headers.get('Origin')
    allowed_origins = {
        f'{request.scheme}://{request.host}',
        f'http://localhost:{PORT}',
        f'http://127.0.0.1:{PORT}'
    }
    if origin and origin not in allowed_origins:
        raise web.HTTPForbidden(text='WebSocket origin not allowed')

    websocket = web.WebSocketResponse()
    await websocket.prepare(request)
    websocket_clients.add(websocket)
    print('[WEBSOCKET] Client connected', flush=True)
    try:
        async for message in websocket:
            if message.type == WSMsgType.ERROR:
                print(f'[WEBSOCKET] Client error: {websocket.exception()}', flush=True)
    finally:
        websocket_clients.discard(websocket)
        print('[WEBSOCKET] Client disconnected', flush=True)
    return websocket


async def serve_html(filename):
    path = PROJECT_ROOT / 'templates' / filename
    if not path.is_file():
        return json_response({'error': 'Page not found'}, status=404)
    return web.FileResponse(path)


async def dashboard(request):
    return await serve_html('index.html')


async def admin_page(request):
    return await serve_html('admin.html')


async def get_session(request):
    user_id = request.query.get('user_id')
    user = db.get_user_by_id(user_id) if user_id else None
    return json_response({'authenticated': bool(user), 'user': user})


async def get_activities(request):
    return json_response(db.get_activities())


async def get_emergency_requests(request):
    return json_response(db.get_emergencies())


async def get_nearby_services(request):
    lat = request.query.get('lat')
    lng = request.query.get('lng')
    return json_response({'services': fetch_nearby_services(lat, lng)})


async def send_otp(request):
    global current_otp, pending_user
    try:
        data = await request.json()
        username = (data.get('username') or '').strip()
        phone = (data.get('phone') or '').strip()
        email = (data.get('email') or '').strip() or None
        if not username or not phone:
            return json_response({'error': 'Name and phone are required'}, status=400)

        user = db.get_user_by_phone(phone)
        user_id = user['id'] if user else db.create_user(username, phone, email)
        resolved_username = user['username'] if user else username
        current_otp = db.generate_otp()
        pending_user = {'id': user_id, 'username': resolved_username, 'phone': phone, 'email': email}
        db.log_activity(user_id, f'otp_requested ({phone})')
        return json_response({'message': 'OTP generated in terminal', 'user_id': user_id})
    except Exception as error:
        return json_response({'error': str(error)}, status=500)


async def verify_otp(request):
    try:
        data = await request.json()
        otp = (data.get('otp') or '').strip()
        if otp and otp == current_otp and pending_user:
            db.log_activity(pending_user['id'], 'login')
            print(f"[LOGIN] {pending_user['username']}", flush=True)
            return json_response({'message': 'Login successful', 'user': pending_user})
        return json_response({'error': 'Invalid OTP'}, status=400)
    except Exception as error:
        return json_response({'error': str(error)}, status=500)


async def logout(request):
    try:
        data = await request.json()
        user_id = data.get('user_id')
        if user_id and db.get_user_by_id(user_id):
            db.log_activity(user_id, 'logout')
            print(f'[LOGOUT] User {user_id}', flush=True)
        return json_response({'message': 'Logged out'})
    except Exception as error:
        return json_response({'error': str(error)}, status=500)


async def track_action(request):
    try:
        data = await request.json()
        user_id = data.get('user_id')
        action = (data.get('action') or 'action').strip()[:150]
        if user_id and not db.get_user_by_id(user_id):
            user_id = None
        db.log_activity(user_id, action)
        print(f'[ACTION] {action} (User: {user_id})', flush=True)
        return json_response({'logged': True})
    except Exception as error:
        return json_response({'error': str(error)}, status=500)


async def create_emergency(request):
    try:
        data = await request.json()
        user_id = data.get('user_id')
        emergency_type = (data.get('emergency_type') or 'medical').strip()
        severity = (data.get('severity') or 'high').strip()
        lat, lng = data.get('location_lat'), data.get('location_lng')
        address = (data.get('address') or '').strip()
        description = (data.get('description') or '').strip()
        phone = (data.get('contact_phone') or '').strip() or None

        if not user_id or not address or not description:
            return json_response({'error': 'All required fields must be filled'}, status=400)

        request_id = db.create_emergency(
            user_id, emergency_type, severity, lat, lng, address, description, phone
        )
        services = fetch_nearby_services(lat, lng)
        db.save_nearby_services(request_id, services)
        db.log_activity(user_id, f'emergency_reported:#{request_id} ({emergency_type})')
        await broadcast_websocket_event('emergency_created', {
            'id': request_id,
            'location_lat': lat,
            'location_lng': lng,
            'emergency_type': emergency_type,
            'severity': severity,
            'status': 'pending'
        })
        print(f'[EMERGENCY #{request_id}] {emergency_type} | {address}', flush=True)
        return json_response({'id': request_id, 'message': 'Report saved', 'services': services}, status=201)
    except Exception as error:
        return json_response({'error': str(error)}, status=500)


async def update_emergency_status(request):
    try:
        data = await request.json()
        request_id = request.match_info['request_id']
        status = data.get('status', 'pending')
        db.update_status(request_id, status)
        db.log_activity(None, f'status_updated:#{request_id} -> {status}')
        await broadcast_websocket_event('emergency_status_updated', {
            'id': request_id,
            'status': status
        })
        return json_response({'message': 'Status updated', 'status': status})
    except Exception as error:
        return json_response({'error': str(error)}, status=500)


async def options(request):
    return web.Response(status=200)


async def not_found(request):
    return json_response({'error': 'Not Found'}, status=404)


def create_app():
    app = web.Application(middlewares=[common_headers], client_max_size=1024 * 1024)
    app.router.add_get('/', dashboard)
    app.router.add_get('/admin', admin_page)
    app.router.add_get('/api/session', get_session)
    app.router.add_get('/api/activities', get_activities)
    app.router.add_get('/api/emergency-requests', get_emergency_requests)
    app.router.add_get('/api/nearby-services', get_nearby_services)
    app.router.add_post('/api/send-otp', send_otp)
    app.router.add_post('/api/verify-otp', verify_otp)
    app.router.add_post('/api/logout', logout)
    app.router.add_post('/api/track-action', track_action)
    app.router.add_post('/api/emergency', create_emergency)
    app.router.add_put('/api/emergency/{request_id}', update_emergency_status)
    app.router.add_get('/ws', websocket_handler)
    app.router.add_route('OPTIONS', '/{tail:.*}', options)
    app.router.add_static('/static/', PROJECT_ROOT / 'static', show_index=False)
    app.router.add_route('*', '/{tail:.*}', not_found)
    return app


if __name__ == '__main__':
    print(f'Seva running at http://localhost:{PORT} (HTTP and WebSocket)', flush=True)
    web.run_app(create_app(), host='0.0.0.0', port=PORT)
