"""Fail if a page has unbalanced tags or points at a script/style file that does not exist."""
import os, re, sys
from html.parser import HTMLParser

TAGS = ("div", "section", "main", "aside", "nav", "details", "button", "form", "table", "ul", "ol", "select", "textarea")

class P(HTMLParser):
    def __init__(self):
        super().__init__(); self.stack = []; self.bad = []; self.refs = []
    def handle_starttag(self, t, a):
        d = dict(a)
        if t in TAGS: self.stack.append((t, self.getpos()))
        if t == "script" and d.get("src") and not d["src"].startswith("http"): self.refs.append(d["src"])
        if t == "link" and d.get("href") and not d["href"].startswith(("http", "data:")) and d.get("rel") == "stylesheet": self.refs.append(d["href"])
    def handle_endtag(self, t):
        if t in TAGS:
            if not self.stack or self.stack[-1][0] != t: self.bad.append((t, self.getpos()))
            else: self.stack.pop()

failed = False
for page in sys.argv[1:]:
    p = P(); p.feed(open(page, encoding="utf-8").read())
    if p.stack or p.bad:
        print(f"{page}: unbalanced tags {p.stack[:3]} {p.bad[:3]}"); failed = True
    for ref in p.refs:
        path = ref.split("?")[0].lstrip("/")
        if not os.path.exists(path): print(f"{page}: missing file {ref}"); failed = True
sys.exit(1 if failed else 0)
