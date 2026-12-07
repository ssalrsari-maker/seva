const CATEGORY_NAMES = {
    medical: 'Medical Emergency',
    fire: 'Fire Emergency',
    police: 'Police Assistance',
    accident: 'Road Accident',
    mechanic: 'Rescue Assistance',
    other: 'Other Emergency'
};

const state = {
    user: null,
    category: 'medical',
    lat: 12.9716,
    lng: 77.5946,
    map: null,
    marker: null,
    reportMarkers: new Map(),
    liveSocket: null,
    reconnectTimer: null,
    services: [],
    serviceFilter: 'all',
    reports: [],
    reportFilter: 'all'
};

const $ = (id) => document.getElementById(id);

function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function toast(msg, isError = false) {
    const el = document.createElement('div');
    el.className = `toast ${isError ? 'error' : ''}`;
    el.textContent = msg;
    $('toastContainer')?.appendChild(el);
    setTimeout(() => el.remove(), 3500);
}

function trackAction(action) {
    fetch('/api/track-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: state.user?.id || null, action })
    }).catch(() => {});
}

// Start App
document.addEventListener('DOMContentLoaded', async () => {
    await checkSavedSession();
    setupCategories();
    setupMap();
    setupLiveUpdates();
    setupForm();
    setupFilters();
    setupAuthModal();
    loadServices();
    loadReports();
    trackAction('page_visit');

    // Pop up login within 5 seconds if user is not logged in
    setTimeout(() => {
        if (!state.user) {
            openAuthModal();
            toast('Please sign in to continue');
            trackAction('login_popup_5s');
        }
    }, 5000);

});

// Categories
function setupCategories() {
    document.querySelectorAll('.category-card').forEach((btn) => {
        btn.addEventListener('click', () => setCategory(btn.dataset.category));
    });
    $('emergencyTypeSelect')?.addEventListener('change', (e) => setCategory(e.target.value));
}

function setCategory(cat) {
    state.category = cat;
    document.querySelectorAll('.category-card').forEach((button) => {
        button.classList.toggle('selected', button.dataset.category === cat);
    });
    if ($('emergencyTypeSelect')) $('emergencyTypeSelect').value = cat;
    if ($('selectedCategoryText')) {
        $('selectedCategoryText').textContent =
            document.querySelector(`.category-card[data-category="${cat}"]`)?.dataset.label || cat;
    }
    trackAction(`category_selected:${cat}`);
}

// Map & Location
function setupMap() {
    $('useCurrentLocationBtn')?.addEventListener('click', detectGPS);
    $('heroDetectGpsBtn')?.addEventListener('click', detectGPS);
    if (!window.L || !$('emergencyMap')) return;
    const map = L.map('emergencyMap').setView([state.lat, state.lng], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    state.map = map;
    state.marker = L.marker([state.lat, state.lng]).addTo(map);

    map.on('click', (e) => {
        setCoords(e.latlng.lat, e.latlng.lng, 'Map pin selected');
        reverseLookup(e.latlng.lat, e.latlng.lng);
    });

    $('recenterMapBtn')?.addEventListener('click', () => map.setView([state.lat, state.lng], 14));
    $('searchAddressBtn')?.addEventListener('click', searchAddress);
}

function setCoords(lat, lng, statusMsg) {
    state.lat = Number(Number(lat).toFixed(6));
    state.lng = Number(Number(lng).toFixed(6));
    $('latitudeInput').value = state.lat;
    $('longitudeInput').value = state.lng;
    $('coordDisplay').textContent = `${state.lat.toFixed(4)}, ${state.lng.toFixed(4)}`;
    $('mapStatusMessage').textContent = statusMsg;
    $('heroLocStatusText').textContent = statusMsg;

    if (state.map) {
        if (!state.marker) state.marker = L.marker([state.lat, state.lng]).addTo(state.map);
        else state.marker.setLatLng([state.lat, state.lng]);
        state.map.setView([state.lat, state.lng], 15);
    }

    trackAction(`location_updated:${state.lat},${state.lng}`);
    loadServices();
}

function detectGPS() {
    if (!navigator.geolocation) return toast('Geolocation not supported', true);
    $('mapStatusMessage').textContent = 'Detecting GPS...';
    navigator.geolocation.getCurrentPosition(
        (pos) => {
            setCoords(pos.coords.latitude, pos.coords.longitude, 'Live GPS Locked');
            reverseLookup(pos.coords.latitude, pos.coords.longitude);
        },
        () => toast('Allow location or click the map', true),
        { enableHighAccuracy: true, timeout: 8000 }
    );
}

async function reverseLookup(lat, lng) {
    try {
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`);
        const data = await res.json();
        if (data?.display_name) $('addressInput').value = data.display_name;
    } catch {}
}

async function searchAddress() {
    const q = $('mapAddressSearchInput').value.trim();
    if (!q) return;
    try {
        const res = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`);
        const hits = await res.json();
        if (hits.length > 0) {
            $('addressInput').value = hits[0].display_name;
            setCoords(hits[0].lat, hits[0].lon, 'Location found');
        } else {
            $('addressInput').value = q;
            toast('Address copied to form');
        }
    } catch {
        $('addressInput').value = q;
    }
}

// Single Simple Emergency Form
function setupForm() {
    $('emergencyForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const address = $('addressInput').value.trim();
        const desc = $('descriptionInput').value.trim();
        const name = $('reporterNameInput').value.trim();
        const phone = $('contactPhoneInput').value.trim();

        if (!address || !desc || !name || !phone) {
            return toast('Please fill in all required fields', true);
        }

        $('submitEmergencyBtn').disabled = true;
        try {
            let userId = state.user?.id;
            if (!userId) {
                const res = await fetch('/api/send-otp', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: name, phone })
                });
                const data = await res.json();
                userId = data.user_id || 1;
                state.user = { id: userId, username: name, phone };
                localStorage.setItem('seva_user', JSON.stringify(state.user));
                renderUserUI();
            }

            const res = await fetch('/api/emergency', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    user_id: userId,
                    emergency_type: $('emergencyTypeSelect').value,
                    severity: $('severitySelect').value,
                    location_lat: $('latitudeInput').value || state.lat,
                    location_lng: $('longitudeInput').value || state.lng,
                    address,
                    description: desc,
                    contact_phone: phone
                })
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result.error || 'Failed to save report');

            toast(`Report #${result.id} saved to MySQL`);
            $('descriptionInput').value = '';
            loadReports();
            loadServices();
        } catch (err) {
            toast(err.message, true);
        } finally {
            $('submitEmergencyBtn').disabled = false;
        }
    });
}

// Nearby Services & Reports
function setupFilters() {
    $('serviceFilters')?.querySelectorAll('.chip').forEach((btn) => {
        btn.addEventListener('click', () => {
            $('serviceFilters').querySelectorAll('.chip').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            state.serviceFilter = btn.dataset.serviceFilter;
            renderServices();
        });
    });

    $('reportFilters')?.querySelectorAll('.chip').forEach((btn) => {
        btn.addEventListener('click', () => {
            $('reportFilters').querySelectorAll('.chip').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            state.reportFilter = btn.dataset.reportFilter;
            renderReports();
        });
    });

    $('refreshNearbyBtn')?.addEventListener('click', loadServices);
    $('refreshReportsBtn')?.addEventListener('click', loadReports);
}

async function loadServices() {
    try {
        const res = await fetch(`/api/nearby-services?lat=${state.lat}&lng=${state.lng}`);
        const data = await res.json();
        state.services = data.services || [];
        $('statNearbyCount').textContent = state.services.length;
        renderServices();
    } catch {}
}

function renderServices() {
    const items = state.services.filter((s) =>
        state.serviceFilter === 'all' || (s.type || '').toLowerCase().includes(state.serviceFilter.toLowerCase())
    );
    $('nearbyServicesContainer').innerHTML = items.length ? items.map((s) => `
        <div class="list-item">
            <div class="item-top">
                <span class="item-title">${esc(s.name)}</span>
                <a href="tel:${esc(s.phone)}" class="btn btn-outline btn-sm">${esc(s.phone)}</a>
            </div>
            <div class="item-sub">${esc(s.address)}</div>
            <div class="item-bottom">
                <span>${esc(s.type)}</span>
                <span>${s.distance} km away</span>
            </div>
        </div>
    `).join('') : '<div class="empty-box">No matching services.</div>';
}

async function loadReports() {
    try {
        const res = await fetch('/api/emergency-requests');
        if (!res.ok) throw new Error(`Failed to load emergency reports (${res.status})`);
        state.reports = await res.json();
        $('statActiveReports').textContent = state.reports.filter((r) => r.status !== 'resolved').length;
        $('statResolvedReports').textContent = state.reports.filter((r) => r.status === 'resolved').length;
        renderReports();
        syncReportMarkers();
    } catch (err) {
        console.error('Failed to load emergency reports:', err);
    }
}

function renderReports() {
    const items = state.reports.filter((r) => {
        return state.reportFilter === 'all' || r.status === state.reportFilter;
    });

    $('reportsListContainer').innerHTML = items.length ? items.map((r) => `
        <div class="list-item">
            <div class="item-top">
                <span class="item-title">#${esc(r.id)} &mdash; ${esc(CATEGORY_NAMES[r.emergency_type] || r.emergency_type)}</span>
                <span class="badge badge-${esc(r.status || 'pending')}">${esc((r.status || 'pending').replace('_', ' ').toUpperCase())}</span>
            </div>
            <div class="item-sub">${esc(r.description)}</div>
            <div class="item-bottom">
                <span>${esc(r.address)}</span>
                <span>${esc(r.username || 'Citizen')}</span>
            </div>
        </div>
    `).join('') : '<div class="empty-box">No emergency reports yet.</div>';
}

function syncReportMarkers() {
    if (!state.map) return;

    const currentIds = new Set();
    state.reports.forEach((report) => {
        if (report.location_lat == null || report.location_lng == null) return;
        const lat = Number(report.location_lat);
        const lng = Number(report.location_lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;

        const id = String(report.id);
        currentIds.add(id);
        const category = CATEGORY_NAMES[report.emergency_type] || report.emergency_type;
        const status = (report.status || 'pending').replace('_', ' ');
        const popup = `<strong>#${esc(id)} — ${esc(category)}</strong><br>${esc(status.toUpperCase())}`;
        let marker = state.reportMarkers.get(id);
        if (!marker) {
            marker = L.marker([lat, lng]).addTo(state.map);
            state.reportMarkers.set(id, marker);
        } else {
            marker.setLatLng([lat, lng]);
        }
        marker.bindPopup(popup);
    });

    state.reportMarkers.forEach((marker, id) => {
        if (!currentIds.has(id)) {
            state.map.removeLayer(marker);
            state.reportMarkers.delete(id);
        }
    });
}

function setupLiveUpdates() {
    const status = $('liveUpdatesStatus');
    if (!window.WebSocket) {
        if (status) status.textContent = 'Live updates unavailable';
        return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws`;
    const connect = () => {
        const socket = new WebSocket(url);
        state.liveSocket = socket;
        if (status) status.textContent = 'Live updates: connecting';

        socket.addEventListener('open', () => {
            if (status) status.textContent = 'Live updates: connected';
        });
        socket.addEventListener('message', (message) => {
            let update;
            try {
                update = JSON.parse(message.data);
            } catch (err) {
                console.error('Invalid live update received:', err);
                return;
            }
            if (update.type === 'emergency_created' || update.type === 'emergency_status_updated') {
                loadReports();
            }
        });
        socket.addEventListener('close', () => {
            if (state.liveSocket !== socket) return;
            if (status) status.textContent = 'Live updates: reconnecting';
            state.reconnectTimer = setTimeout(connect, 2000);
        });
        socket.addEventListener('error', () => socket.close());
    };

    connect();
    window.addEventListener('beforeunload', () => {
        clearTimeout(state.reconnectTimer);
        const socket = state.liveSocket;
        state.liveSocket = null;
        socket?.close();
    });
}

// Session & OTP Login
async function checkSavedSession() {
    try {
        const saved = JSON.parse(localStorage.getItem('seva_user') || 'null');
        if (saved?.id) {
            const res = await fetch(`/api/session?user_id=${saved.id}`);
            const data = await res.json();
            if (data.authenticated) state.user = data.user;
            else localStorage.removeItem('seva_user');
        }
    } catch {}
    renderUserUI();
}

function renderUserUI() {
    const loggedIn = Boolean(state.user);
    $('guestAuthArea')?.classList.toggle('hidden', loggedIn);
    $('userProfileArea')?.classList.toggle('hidden', !loggedIn);
    if (loggedIn) {
        $('navUsername').textContent = state.user.username;
        if (!$('reporterNameInput').value) $('reporterNameInput').value = state.user.username;
        if (!$('contactPhoneInput').value) $('contactPhoneInput').value = state.user.phone || '';
    }
}

function openAuthModal() {
    $('authModal')?.classList.remove('hidden');
    $('loginStepForm')?.classList.remove('hidden');
    $('otpStepForm')?.classList.add('hidden');
    $('authStep1Error')?.classList.add('hidden');
    $('authStep2Error')?.classList.add('hidden');
}

function setupAuthModal() {
    $('openAuthModalBtn')?.addEventListener('click', openAuthModal);
    $('closeAuthModalBtn')?.addEventListener('click', () => $('authModal')?.classList.add('hidden'));
    $('backToLoginStepBtn')?.addEventListener('click', () => {
        $('otpStepForm')?.classList.add('hidden');
        $('loginStepForm')?.classList.remove('hidden');
    });

    $('loginStepForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const error = $('authStep1Error');
        const submitButton = $('loginStepForm').querySelector('[type="submit"]');
        error.classList.add('hidden');
        submitButton.disabled = true;
        try {
            const res = await fetch('/api/send-otp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: $('authUsername').value.trim(),
                    phone: $('authPhone').value.trim(),
                    email: $('authEmail').value.trim()
                })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not send OTP');
            $('loginStepForm').classList.add('hidden');
            $('otpStepForm').classList.remove('hidden');
            $('authOtpInput').focus();
            toast('OTP printed in the server terminal');
        } catch (err) {
            error.textContent = err.message || 'Could not send OTP. Please try again.';
            error.classList.remove('hidden');
        } finally {
            submitButton.disabled = false;
        }
    });

    $('otpStepForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const error = $('authStep2Error');
        const submitButton = $('otpStepForm').querySelector('[type="submit"]');
        error.classList.add('hidden');
        submitButton.disabled = true;
        try {
            const res = await fetch('/api/verify-otp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ otp: $('authOtpInput').value.trim() })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Invalid OTP');

            state.user = data.user;
            localStorage.setItem('seva_user', JSON.stringify(state.user));
            renderUserUI();
            $('authModal').classList.add('hidden');
            toast(`Welcome, ${state.user.username}`);
        } catch (err) {
            error.textContent = err.message || 'Could not verify OTP. Please try again.';
            error.classList.remove('hidden');
        } finally {
            submitButton.disabled = false;
        }
    });

    $('logoutBtn')?.addEventListener('click', async () => {
        if (state.user?.id) {
            await fetch('/api/logout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ user_id: state.user.id })
            });
        }
        state.user = null;
        localStorage.removeItem('seva_user');
        renderUserUI();
        toast('Logged out');
    });
}
