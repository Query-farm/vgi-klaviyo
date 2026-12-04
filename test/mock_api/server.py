"""Offline Klaviyo JSON:API fixture with strict request validation."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer
from urllib.parse import parse_qs, urlencode, urlparse

TOKEN = os.environ.get('MOCK_API_TOKEN', 'test-token')
FLAKY = os.environ.get('MOCK_API_FLAKY') == '1'
SEEN = set()
PROFILES = [{'type': 'profile', 'id': f'p{i}', 'attributes': {
    'email': f'customer-{i}@example.invalid' if i != 3 else None,
    'external_id': f'square-customer-{i}', 'created': '2026-01-01T00:00:00Z',
    'updated': '2026-02-01T12:00:00Z', 'properties': {'loyalty': i}}} for i in range(1, 6)]

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def send(self, status, body=None, headers=None):
        self.send_response(status)
        self.send_header('Content-Type', 'application/vnd.api+json')
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.end_headers()
        if body is not None: self.wfile.write(json.dumps(body).encode())
    def auth(self):
        if self.headers.get('Authorization') != 'Klaviyo-API-Key ' + TOKEN:
            self.send(401, {'errors': [{'detail': 'invalid key'}]}); return False
        if self.headers.get('revision') != '2026-10-15':
            self.send(400, {'errors': [{'detail': 'revision required'}]}); return False
        return True
    def do_GET(self):
        if not self.auth(): return
        url = urlparse(self.path); params = parse_qs(url.query)
        path = url.path.rstrip('/')
        if FLAKY and self.path not in SEEN:
            SEEN.add(self.path); self.send(429, {}, {'Retry-After': '0'}); return
        kind = path.split('/')[2] if path.startswith('/api/') else ''
        allowed = {'filter', 'page[cursor]'}
        if kind not in ['accounts', 'metrics']: allowed.add('page[size]')
        if kind == 'accounts': allowed = set()
        if not set(params).issubset(allowed): self.send(400, {}); return
        filt = params.get('filter', [''])[0]
        size = int(params.get('page[size]', ['2'])[0]); cursor = int(params.get('page[cursor]', ['0'])[0])
        maximum = 10 if kind in ['lists', 'segments'] and not path.endswith('/profiles') else 50 if kind == 'flows' else 100
        if size > maximum: self.send(400, {}); return
        if kind == 'campaigns' and 'messages.channel' in filt:
            self.send(400, {}); return
        if kind == 'profiles' or path.endswith('/profiles'):
            data = PROFILES
        elif kind == 'events':
            data = [{'type': 'event', 'id': 'e1', 'attributes': {'datetime': '2026-01-02T03:04:05Z', 'event_properties': {'order_id': 'order-1'}}, 'relationships': {'profile': {'data': {'id': 'p1'}}, 'metric': {'data': {'id': 'm1'}}}}]
        elif kind == 'accounts':
            data = [{'id': 'a1', 'attributes': {'contact_information': {'organization_name': 'Fixture Store'}}}]
        elif path.endswith('/import-errors'):
            data = [{'type': 'import-error', 'id': f'err-{i}', 'attributes': {'code': 'invalid', 'title': 'Invalid input', 'detail': 'Invalid email', 'source': {'pointer': '/email'}, 'original_payload': {'email': 'invalid'}}} for i in range(1,4)]
        elif kind == 'profile-bulk-import-jobs':
            data = [{'id': 'job-1', 'attributes': {'status': 'completed', 'created_at': '2026-01-01T00:00:00Z', 'completed_at': '2026-01-01T00:01:00Z'}}]
            if path != '/api/profile-bulk-import-jobs':
                if params: self.send(400, {}); return
                self.send(200, {'data': data[0]}); return
        elif kind in ['metrics', 'lists', 'segments', 'flows', 'campaigns']:
            data = [{'id': f'{kind}-{i}', 'attributes': {'name': f'{kind} {i}', 'status': 'draft', 'created': '2026-01-01T00:00:00Z', 'updated': '2026-01-02T00:00:00Z', 'created_at': '2026-01-01T00:00:00Z', 'updated_at': '2026-01-02T00:00:00Z'}} for i in range(1, 4)]
        else: self.send(404, {}); return
        if kind == 'campaigns':
            for row in data:
                row['attributes'] = {'definition': {'name': row['attributes']['name'], 'builder': 'canvas'}, 'created_at': '2026-01-01T00:00:00Z', 'updated_at': '2026-01-02T00:00:00Z'}
        if filt == 'fixture_empty': data = []
        next_url = None
        if cursor + size < len(data):
            params['page[cursor]'] = [str(cursor + size)]
            next_url = f'http://127.0.0.1:{self.server.server_port}{url.path}?' + urlencode(params, doseq=True)
        if filt == 'fixture_cross_origin': next_url = 'https://untrusted.invalid/api/profiles/'
        if filt == 'fixture_repeat': next_url = f'http://127.0.0.1:{self.server.server_port}{self.path}'
        if filt == 'fixture_empty_page' and cursor == 0:
            params['page[cursor]'] = ['1']
            next_url = f'http://127.0.0.1:{self.server.server_port}{url.path}?' + urlencode(params, doseq=True)
            page = []
        else: page = data[cursor:cursor+size]
        self.send(200, {'data': page, 'links': {'next': next_url}})
    def do_POST(self):
        if not self.auth(): return
        path = urlparse(self.path).path.rstrip('/')
        try:
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            d = body['data']; a = d['attributes']
            if path == '/api/profile-bulk-import-jobs':
                assert d['type'] == 'profile-bulk-import-job'
                rows = a['profiles']['data']
                assert 0 < len(rows) <= 1000
                assert all(p['type'] == 'profile' and 'subscriptions' not in p.get('attributes', {}) for p in rows)
                self.send(202, {'data': {'id': f'job-{len(rows)}', 'type': d['type'], 'attributes': {'status': 'queued'}}})
            elif path == '/api/event-bulk-create-jobs':
                assert d['type'] == 'event-bulk-create-job'
                groups = a['events-bulk-create']['data']
                count = 0
                for group in groups:
                    assert group['type'] == 'event-bulk-create'
                    assert group['attributes']['profile']['data']['type'] == 'profile'
                    for event in group['attributes']['events']['data']:
                        e = event['attributes']; count += 1
                        assert event['type'] == 'event' and 'profile' not in e
                        assert e['unique_id'] and e['time'] and isinstance(e['properties'], dict)
                        assert e['metric']['data']['type'] == 'metric'
                assert 0 < count <= 1000
                self.send(202)
            else: self.send(404, {})
        except (KeyError, AssertionError, ValueError, TypeError): self.send(400, {})



class LoopbackHTTPServer(ThreadingHTTPServer):
    """Fixture servers need no reverse-DNS lookup during HTTPServer.server_bind."""
    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name = 'localhost'
        self.server_port = self.server_address[1]


if __name__ == '__main__':
    server = LoopbackHTTPServer(('127.0.0.1', 0), Handler)
    print(f'PORT:{server.server_port}', flush=True)
    server.serve_forever()
