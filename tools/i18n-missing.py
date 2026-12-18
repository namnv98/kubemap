#!/usr/bin/env python3
"""List Vietnamese texts in the UI sources (static/*.js|html, Java messages) that have no English entry in
src/main/resources/static/i18n/en.js. Run after adding UI text; add the missing ones to en.js.
Usage: python3 tools/i18n-missing.py"""
import glob, json, os, re
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'main')
VI = re.compile(r'[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]', re.I)
src = open(os.path.join(ROOT, 'resources/static/i18n/en.js'), encoding='utf-8').read()
# the I18N_EN object only (I18N_EN_RE follows it); en.js is JavaScript: drop /* comment */ lines and the last trailing comma
body = src[src.index('window.I18N_EN = {') + len('window.I18N_EN = '):]
body = body[:body.index('\n};') + 2]
body = re.sub(r'^\s*/\*.*?\*/\s*$', '', body, flags=re.M | re.S)
body = re.sub(r',\s*}$', '}', body.strip())
have = set(json.loads(body))
clean = lambda p: p.strip().strip(' ·:,—-–()[]').strip()
missing = set()
for f in glob.glob(ROOT + '/resources/static/*.js') + glob.glob(ROOT + '/resources/static/*.html'):
    if f.endswith('i18n.js'): continue
    for line in open(f, encoding='utf-8'):
        if line.strip().startswith(('//', '*', '/*')): continue
        for p in re.split(r"\$\{|['\"`<>{}\n]|\\n", re.sub(r'\s//\s.*$', '', line)):
            p = clean(p)
            if VI.search(p) and p not in have: missing.add(p)
for f in glob.glob(ROOT + '/java/**/*.java', recursive=True):
    for line in open(f, encoding='utf-8'):
        if line.strip().startswith(('//', '*', '/*')): continue
        for m in re.finditer(r'"((?:[^"\\]|\\.)*)"', line):
            for p in re.split(r'%[sd]|\{\}|\\n', m.group(1)):
                p = clean(p)
                if VI.search(p) and p not in have: missing.add(p)
for p in sorted(missing): print(p)
print(f'== {len(missing)} missing', flush=True)
