"""Mock Canvas for testing kth-canvas-download.user.js in headless Chromium.

usage: python3 -I test/mock_canvas.py kth-canvas-download.user.js <outdir> <course_id: 123|456> <mode: page|course> [layout] [saveAs]
  course 456 = Files tab, folders and page list hidden (student view of a locked-down course)
  layout: auto|modules|folders|flat   saveAs: zip|files, or none = scan only + screenshot to <outdir>/shot.png
  Output: <outdir>/report.txt (panel contents), done.txt (final status), the ZIP / files it saved.
"""
import json, os, random, subprocess, sys, threading, urllib.parse
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

USERSCRIPT, OUT, CID, MODE = sys.argv[1:5]
LAYOUT = sys.argv[5] if len(sys.argv) > 5 else 'auto'
SAVEAS = sys.argv[6] if len(sys.argv) > 6 else 'zip'
os.makedirs(OUT, exist_ok=True)
HIDDEN = CID == '456'          # course 456: Files tab, folders and page list hidden
random.seed(1)

FOLDERS = {'1': 'course files', '2': 'course files/Föreläsningar', '3': 'course files/Övningar/Vecka 1'}
FILES = {
    '900': ('Kurs-PM MJ1112.pdf', '1'), '901': ('F1 slides.pdf', '2'), '902': ('F2 slides.pdf', '2'),
    '903': ('Extra.pdf', '1'), '904': ('Extra.pdf', '1'), '905': ('Lab-PM.docx', '3'),
    '906': ('Schema ändrat.pdf', '1'), '907': ('Tentamen år 2024.pdf', '1'), '908': ('Facit.pdf', '1'),
    '909': ('Only in files tab.txt', '3'),
}
CONTENT = {fid: (f'content of {fid} '.encode() * 50) for fid in FILES}
CONTENT['905'] = bytes(random.getrandbits(8) for _ in range(300_000))


def fileobj(host, fid):
    name, folder = FILES[fid]
    locked = fid == '908'
    return {'id': fid, 'display_name': name, 'filename': name.replace(' ', '+'), 'size': len(CONTENT[fid]),
            'folder_id': folder, 'content-type': 'application/pdf', 'modified_at': '2025-09-01T10:00:00Z',
            'locked_for_user': locked,
            'url': '' if locked else f'http://{host}/files/{fid}/download?download_frd=1&verifier=v{fid}'}


def bodies(cid, host):
    return {
        'week-1': f'<p><a class="instructure_file_link" title="F1 slides.pdf" href="/courses/{cid}/files/901?wrap=1">F1</a>'
                  f' <a href="/courses/{cid}/files/903/download?download_frd=1">Extra</a></p>',
        'info': f'<p><span data-api-endpoint="http://{host}/api/v1/courses/{cid}/files/904">x</span>'
                f' <a href="/courses/{cid}/files/907/download">Tenta 2024</a> <a href="mailto:x@kth.se">mail</a>'
                f' <a href="/courses/{cid}/files">Files tab</a></p>',
    }


MODULES = [
    {'id': '1', 'name': 'Vecka 1', 'items': [
        {'id': '11', 'type': 'File', 'content_id': '901', 'title': 'F1 slides.pdf'},
        {'id': '10', 'type': 'SubHeader', 'title': 'Läsning'},
        {'id': '14', 'type': 'Page', 'page_url': 'week-1', 'title': 'Vecka 1'}]},
    {'id': '2', 'name': 'Vecka 2: Entropi'},   # items omitted -> must be fetched separately
]
MODULE2_ITEMS = [
    {'id': '12', 'type': 'File', 'content_id': '902', 'title': 'F2 slides.pdf'},
    {'id': '13', 'type': 'File', 'content_id': '909', 'title': 'Only in files tab.txt'},
    {'id': '15', 'type': 'Assignment', 'content_id': '50', 'title': 'Lab 1'},
]

PAGE_HTML = """<!DOCTYPE html><html><head><meta charset="utf-8"><title>Vecka 1: MJ1112 HT25</title>
<script>
window.GM_xmlhttpRequest = (o) => {
  const ac = new AbortController();
  fetch(o.url, { signal: ac.signal, credentials: 'include' }).then(async r => {
    const buf = await r.arrayBuffer();
    o.onprogress && o.onprogress({ loaded: buf.byteLength, total: buf.byteLength });
    const headers = [...r.headers].map(([k, v]) => `${k}: ${v}`).join('\\r\\n');
    o.onload({ status: r.status, response: buf, responseHeaders: headers, finalUrl: r.url });
  }).catch(e => e.name === 'AbortError' ? (o.onabort && o.onabort()) : o.onerror(e));
  return { abort: () => ac.abort() };
};
localStorage.setItem('kthdl:prefs', JSON.stringify({ layout: '%(layout)s', saveAs: '%(saveas)s' }));
window.addEventListener('error', e => fetch('/done', {method:'POST', body:'PAGE ERROR ' + e.message}));
const post = (path, body) => fetch(path, { method: 'POST', body });
HTMLAnchorElement.prototype.click = function () {
  if (this.href.startsWith('blob:')) fetch(this.href).then(r => r.blob())
    .then(b => post('/upload?name=' + encodeURIComponent(this.download), b));
};
const waitFor = async (fn, ms = 20000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };
window.addEventListener('load', async () => {
  try {
    await waitFor(() => document.getElementById('kth-canvas-dl'));
    const root = document.getElementById('kth-canvas-dl').shadowRoot;
    root.querySelector('.fab').click();
    root.querySelector('[data-scan="%(mode)s"]').click();
    await waitFor(() => !root.querySelector('[data-scan]').disabled && root.querySelector('.list:not([hidden])'));
    const list = [...root.querySelectorAll('.grp, .f')].map(el =>
      (el.classList.contains('grp') ? '[' : '    ') + el.textContent.replace(/\\s+/g, ' ').trim() +
      (el.querySelector('input').checked ? '  ✓' : '') + (el.querySelector('input').indeterminate ? '  ~' : ''));
    await post('/report', [root.querySelector('.status').textContent, root.querySelector('.notes').textContent,
      root.querySelector('.chips').textContent, root.querySelector('.go').textContent, ...list].join('\\n'));
    if ('%(saveas)s' === 'none') return;
    root.querySelector('.go').click();
    await waitFor(() => /saved|failed|Failed/.test(root.querySelector('.status').textContent));
    await new Promise(r => setTimeout(r, 1500));
    await post('/done', root.querySelector('.status').textContent);
  } catch (e) { await post('/done', 'DRIVER ERROR ' + e.stack); }
});
</script>
</head>
<body><div id="content"><h1>Vecka 1</h1>%(body)s
<ul class="context_module_items"><li><a href="/courses/%(cid)s/modules/items/12">F2 slides.pdf</a></li></ul></div>
<div class="module-sequence-footer"><a href="/courses/%(cid)s/modules/items/13">Next</a></div><script src="/userscript.js"></script></body></html>"""

done = threading.Event()


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body=b'', ctype='application/json', headers=()):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def json(self, obj, link=None):
        hdr = [('Link', f'<{link}>; rel="next",<http://x/first>; rel="first"')] if link else []
        self.send(200, b'while(1);' + json.dumps(obj).encode(), headers=hdr)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        data = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        if u.path == '/upload':
            name = urllib.parse.parse_qs(u.query)['name'][0]
            open(os.path.join(OUT, name), 'wb').write(data)
        elif u.path == '/report':
            open(os.path.join(OUT, 'report.txt'), 'wb').write(data)
        elif u.path == '/done':
            open(os.path.join(OUT, 'done.txt'), 'wb').write(data)
            done.set()
        self.send(200, b'{}')

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        p, host = u.path, self.headers['Host']
        if p == '/userscript.js':
            return self.send(200, open(USERSCRIPT, 'rb').read(), 'text/javascript')
        if p.startswith(f'/courses/{CID}/pages/'):
            html = PAGE_HTML % {'layout': LAYOUT, 'saveas': SAVEAS, 'mode': MODE, 'cid': CID, 'body': bodies(CID, host)['week-1']}
            return self.send(200, html.encode(), 'text/html; charset=utf-8')
        if p.startswith('/storage/'):
            fid = p.split('/')[2]
            fn = urllib.parse.quote(FILES[fid][0])
            return self.send(200, CONTENT[fid], 'application/octet-stream',
                             [('Content-Disposition', f"attachment; filename=\"x.pdf\"; filename*=UTF-8''{fn}")])
        parts = p.strip('/').split('/')
        if 'download' in parts and 'files' in parts:
            fid = parts[parts.index('files') + 1]
            return self.send(302, b'', headers=[('Location', f'/storage/{fid}?sig=abc')])
        api = p[len('/api/v1'):] if p.startswith('/api/v1') else None
        if api is None:
            return self.send(404, b'not found', 'text/plain')
        c = f'/courses/{CID}'
        if api == c:
            return self.json({'id': CID, 'name': 'MJ1112 HT25 Termodynamik', 'course_code': 'MJ1112',
                              'syllabus_body': f'<a href="/courses/{CID}/files/900/download">Kurs-PM</a>'})
        if api == f'{c}/folders':
            if HIDDEN: return self.send(401, b'{"status":"unauthorized"}')
            fl = [{'id': k, 'full_name': v} for k, v in FOLDERS.items()]
            if q.get('page') == ['2']: return self.json(fl[2:])
            return self.json(fl[:2], link=f'http://{host}/api/v1{c}/folders?page=2&per_page=100')
        if api == f'{c}/files':
            if HIDDEN: return self.send(401, b'{"status":"unauthorized"}')
            return self.json([fileobj(host, f) for f in FILES if f != '907'])
        if api == f'{c}/modules':
            if q.get('page') == ['2']: return self.json(MODULES[1:])
            return self.json(MODULES[:1], link=f'http://{host}/api/v1{c}/modules?include[]=items&page=2&per_page=100')
        if api == f'{c}/modules/2/items':
            return self.json(MODULE2_ITEMS)
        if api == f'{c}/pages':
            if HIDDEN: return self.send(401, b'{"status":"unauthorized"}')
            b = bodies(CID, host)
            return self.json([{'url': 'week-1', 'body': b['week-1']}, {'url': 'info'}])
        if api.startswith(f'{c}/pages/'):
            slug = api.split('/')[-1]
            b = bodies(CID, host)
            return self.json({'url': slug, 'body': b[slug]}) if slug in b else self.send(404, b'{}')
        if api == f'{c}/front_page':
            return self.send(404, b'{}')
        if api == f'{c}/assignments':
            return self.json([{'id': '50', 'description': f'<a href="http://{host}/courses/{CID}/files/905/download">Lab-PM</a>'}])
        if api == f'{c}/discussion_topics':
            if q.get('only_announcements') == ['true']:
                return self.json([{'id': '70', 'message': '<p>Nytt schema</p>',
                                   'attachments': [fileobj(host, '906')]}])
            return self.json([])
        if api == f'{c}/quizzes':
            return self.send(404, b'{}')
        if parts[2] == 'files' or (len(parts) > 5 and parts[4] == 'files'):
            fid = parts[-1]
            if fid == '907' or fid not in FILES: return self.send(403, b'{}')
            return self.json(fileobj(host, fid))
        return self.send(404, b'{}')


srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
url = f'http://127.0.0.1:{port}/courses/{CID}/pages/week-1'
prof = os.path.join(OUT, 'profile')
shot = [f'--screenshot={OUT}/shot.png', '--window-size=1100,820', '--virtual-time-budget=15000', '--hide-scrollbars'] if SAVEAS == 'none' else []
chrome = subprocess.Popen(['chromium', '--headless=new', '--disable-gpu', f'--user-data-dir={prof}',
                           '--no-first-run', *shot, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ok = chrome.wait(60) == 0 if SAVEAS == 'none' else done.wait(60)
chrome.kill()
srv.shutdown()
print('finished' if ok else 'TIMEOUT')
