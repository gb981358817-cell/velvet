"""Monta o site público a partir do app (volta/index.html).
Uso: python3 build.py   (lê config.json, se existir)"""
import json, os, re, shutil, hashlib, base64
SRC = '/home/claude/volta'
OUT = os.path.dirname(os.path.abspath(__file__))
cfg = {}
if os.path.exists(os.path.join(OUT, 'config.json')):
    cfg = json.load(open(os.path.join(OUT, 'config.json')))
h = open(os.path.join(SRC, 'index.html'), encoding='utf-8').read()
sb = cfg.get('supabase', {})
legal = cfg.get('legal', {})
h = h.replace('window.VELVET=window.VELVET||{url:"",key:""};', 'window.VELVET=' + json.dumps({'url': sb.get('url', ''), 'key': sb.get('anonKey', '')}) + ';')
h = h.replace('window.VELVET_LEGAL=window.VELVET_LEGAL||{razao:"",doc:"",email:"",whats:"",endereco:"",cidade:""};', 'window.VELVET_LEGAL=' + json.dumps(legal, ensure_ascii=False) + ';')
h = h.replace('<script>window.VELVET=', '<script src="vendor/supabase.js"></script>\n<script>window.VELVET=', 1)
hashes = []
for m in re.finditer(r'<script>([\s\S]*?)</script>', h):
    hashes.append("'sha256-" + base64.b64encode(hashlib.sha256(m.group(1).encode('utf-8')).digest()).decode() + "'")
csp = ("default-src 'self'; script-src 'self' " + ' '.join(hashes) + "; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data: blob: https://*.supabase.co; font-src 'self'; "
       "connect-src 'self' https://*.supabase.co wss://*.supabase.co; "
       "object-src 'none'; base-uri 'self'; form-action 'self'; frame-src 'none'; worker-src 'self' blob:")
h = h.replace('<meta name="viewport" content="width=device-width, initial-scale=1">',
              '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
              f'<meta http-equiv="Content-Security-Policy" content="{csp}">\n'
              '<meta name="referrer" content="strict-origin-when-cross-origin">\n'
              '<meta name="description" content="Velvet: agenda, retorno de clientes e comunidade para lash designers, designers de sobrancelha e nail designers. Teste 7 dias grátis.">', 1)
h = re.sub(r'<meta name="claude:search"[^>]*>\n?', '', h)
open(os.path.join(OUT, 'index.html'), 'w', encoding='utf-8').write(h)
for d in ('img', 'fonts'):
    dst = os.path.join(OUT, d)
    shutil.rmtree(dst, ignore_errors=True)
    shutil.copytree(os.path.join(SRC, d), dst, ignore=shutil.ignore_patterns('jm-logo.jpg'))
print('site montado', 'com servidor' if sb.get('url') else 'sem servidor (só página de vendas)', len(hashes), 'scripts')
