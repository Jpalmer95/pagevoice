"""Article / web page and plain-text paragraph extractor for pagevoice.

Zero third-party HTML parser dependencies (uses Python stdlib html.parser + httpx).
Extracts clean title + readable paragraphs suitable for local TTS playback from:
  - arbitrary http/https URLs (articles, blogs, docs, Wikipedia, Substack, etc.)
  - pasted plain text or markdown snippets
"""
from __future__ import annotations

import html
import re
from html.parser import HTMLParser
from typing import Any
from urllib.parse import urlparse

import httpx

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

MAX_HTML_BYTES = 5 * 1024 * 1024  # 5 MB cap
MAX_PARAGRAPH_CHARS = 750  # Split huge walls of text cleanly on sentence boundaries

SKIP_TAGS = {
    "script", "style", "noscript", "svg", "canvas", "iframe", "template",
    "nav", "footer", "aside", "form", "button", "select", "option", "textarea",
    "input", "menu", "dialog", "figure", "figcaption",
}

BLOCK_TAGS = {"p", "li", "h1", "h2", "h3", "h4", "blockquote", "pre", "dd", "dt"}
CONTAINER_TAGS = {"article", "main", "section", "div", "body"}

NOISE_ATTR_RE = re.compile(
    r"(^|[\s_-])(nav|navbar|menu|sidebar|side-bar|footer|header|breadcrumb|"
    r"cookie|consent|banner|modal|popup|advert|ad-slot|sponsor|promo|related|"
    r"share|social|comment|comments|subscribe|newsletter|signup|sign-up|"
    r"toc|table-of-contents|pagination|toolbar|masthead|skip-link)([\s_-]|$)",
    re.I,
)

PRIMARY_ATTR_RE = re.compile(
    r"(^|[\s_-])(article|post-content|entry-content|article-body|story-body|"
    r"main-content|markdown-body|prose|reader|content-body|post-body|body-text)([\s_-]|$)",
    re.I,
)


def _normalize_ws(text: str) -> str:
    text = html.unescape(text)
    text = text.replace("\xa0", " ")
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n+", " ", text)
    return text.strip()


def split_long_paragraph(text: str, max_chars: int = MAX_PARAGRAPH_CHARS) -> list[str]:
    """Split overly long paragraphs along sentence boundaries so TTS stays snappy."""
    clean = _normalize_ws(text)
    if not clean:
        return []
    if len(clean) <= max_chars:
        return [clean]

    sentences = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'“‘(])", clean)
    if len(sentences) <= 1:
        # Fallback: split on commas/semicolons or spaces near max_chars
        chunks: list[str] = []
        rest = clean
        while len(rest) > max_chars:
            cut = rest.rfind("; ", 0, max_chars)
            if cut < max_chars // 2:
                cut = rest.rfind(", ", 0, max_chars)
            if cut < max_chars // 2:
                cut = rest.rfind(" ", 0, max_chars)
            if cut <= 0:
                cut = max_chars
            chunks.append(rest[: cut + 1].strip())
            rest = rest[cut + 1 :].strip()
        if rest:
            chunks.append(rest)
        return [c for c in chunks if c]

    out: list[str] = []
    cur = ""
    for sent in sentences:
        sent = sent.strip()
        if not sent:
            continue
        if not cur:
            cur = sent
        elif len(cur) + 1 + len(sent) <= max_chars:
            cur = f"{cur} {sent}"
        else:
            out.append(cur)
            cur = sent
    if cur:
        out.append(cur)
    return out


def extract_paragraphs_from_text(raw_text: str, title: str = "") -> dict[str, Any]:
    """Split pasted plain text or markdown into clean spoken paragraphs."""
    normalized = raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return {"title": title or "Pasted Text", "url": "", "paragraphs": []}

    raw_blocks = re.split(r"\n\s*\n+", normalized)
    if len(raw_blocks) == 1 and "\n" in normalized:
        # Single-newline separated notes/lines
        lines = [ln.strip() for ln in normalized.splitlines() if ln.strip()]
        if len(lines) > 1:
            raw_blocks = lines

    paragraphs: list[str] = []
    inferred_title = title.strip()
    for block in raw_blocks:
        # Clean light markdown decoration so TTS reads naturally
        cleaned = re.sub(r"^#{1,6}\s+", "", block.strip())
        cleaned = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", cleaned)
        cleaned = re.sub(r"[*_`]{1,3}([^*_`]+)[*_`]{1,3}", r"\1", cleaned)
        cleaned = _normalize_ws(cleaned)
        if not cleaned:
            continue
        if not inferred_title:
            inferred_title = cleaned[:90] + ("…" if len(cleaned) > 90 else "")
        paragraphs.extend(split_long_paragraph(cleaned))

    return {
        "title": inferred_title or "Pasted Text",
        "url": "",
        "paragraphs": paragraphs,
    }


class _DOMNode:
    __slots__ = ("tag", "attrs", "children", "text_parts", "parent")

    def __init__(self, tag: str, attrs: dict[str, str], parent: _DOMNode | None = None):
        self.tag = tag
        self.attrs = attrs
        self.children: list[_DOMNode] = []
        self.text_parts: list[str] = []
        self.parent = parent


class _SimpleDOMBuilder(HTMLParser):
    VOID_TAGS = {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _DOMNode("document", {})
        self.cur = self.root
        self.title_parts: list[str] = []
        self._in_title = False
        self.og_title: str = ""
        self.meta_desc: str = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if tag == "meta":
            prop = (attr_map.get("property") or attr_map.get("name") or "").lower()
            content = attr_map.get("content", "").strip()
            if prop in ("og:title", "twitter:title") and content and not self.og_title:
                self.og_title = content
            elif prop in ("description", "og:description") and content and not self.meta_desc:
                self.meta_desc = content
            return

        if tag == "title":
            self._in_title = True
            return

        if tag == "br":
            self.cur.text_parts.append(" ")
            return

        node = _DOMNode(tag, attr_map, parent=self.cur)
        self.cur.children.append(node)
        if tag not in self.VOID_TAGS:
            self.cur = node

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag == "title":
            self._in_title = False
            return
        if tag in self.VOID_TAGS:
            return
        # Walk up to find matching open tag (tolerant of malformed HTML)
        walk: _DOMNode | None = self.cur
        while walk is not None and walk is not self.root:
            if walk.tag == tag:
                self.cur = walk.parent or self.root
                return
            walk = walk.parent

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title_parts.append(data)
            return
        if data:
            self.cur.text_parts.append(data)


def _is_hidden_or_noise(node: _DOMNode) -> bool:
    if node.tag in SKIP_TAGS:
        return True
    attrs = node.attrs
    if "hidden" in attrs or attrs.get("aria-hidden", "").lower() == "true":
        return True
    style = attrs.get("style", "").lower().replace(" ", "")
    if "display:none" in style or "visibility:hidden" in style:
        return True
    role = attrs.get("role", "").lower()
    if role in ("navigation", "banner", "contentinfo", "complementary", "dialog", "menu", "menubar", "search"):
        return True
    ident = f"{attrs.get('id', '')} {attrs.get('class', '')}"
    if ident.strip() and NOISE_ATTR_RE.search(ident) and not PRIMARY_ATTR_RE.search(ident):
        return True
    return False


def _node_text(node: _DOMNode, link_chars: list[int] | None = None) -> str:
    if _is_hidden_or_noise(node):
        return ""
    parts: list[str] = []
    if node.text_parts:
        parts.append(" ".join(node.text_parts))
    for ch in node.children:
        t = _node_text(ch, link_chars)
        if t:
            parts.append(t)
    joined = _normalize_ws(" ".join(parts))
    if link_chars is not None and node.tag == "a":
        link_chars[0] += len(joined)
    return joined


def _collect_blocks(node: _DOMNode, out: list[tuple[str, str]]) -> None:
    if _is_hidden_or_noise(node):
        return
    if node.tag in BLOCK_TAGS:
        # If this block contains nested <p>/<li>/<blockquote>, recurse instead to avoid duplication
        has_nested_block = any(c.tag in ("p", "li", "blockquote", "h1", "h2", "h3") for c in node.children)
        if not has_nested_block:
            link_len = [0]
            txt = _node_text(node, link_len)
            if not txt:
                return
            is_heading = node.tag in ("h1", "h2", "h3", "h4")
            min_len = 8 if is_heading else 24
            if len(txt) < min_len:
                return
            # Skip link-farm list items / menu lines (mostly hyperlink text & short)
            if node.tag == "li" and len(txt) < 120 and link_len[0] > len(txt) * 0.75:
                return
            if node.tag == "pre" and len(txt) > 500:
                return  # skip giant raw code dumps
            out.append((node.tag, txt))
            return
    for ch in node.children:
        _collect_blocks(ch, out)


def _score_container(node: _DOMNode) -> tuple[float, list[tuple[str, str]]]:
    blocks: list[tuple[str, str]] = []
    _collect_blocks(node, blocks)
    if not blocks:
        return 0.0, []
    p_chars = sum(len(t) for tag, t in blocks if tag in ("p", "blockquote"))
    all_chars = sum(len(t) for _, t in blocks)
    ident = f"{node.attrs.get('id', '')} {node.attrs.get('class', '')}"
    bonus = 1.0
    if node.tag == "article":
        bonus = 1.45
    elif node.tag == "main" or node.attrs.get("role", "").lower() == "main":
        bonus = 1.3
    elif PRIMARY_ATTR_RE.search(ident):
        bonus = 1.25
    score = (p_chars * 1.4 + all_chars * 0.4) * bonus
    return score, blocks


def extract_from_html(html_text: str, url: str = "") -> dict[str, Any]:
    parser = _SimpleDOMBuilder()
    parser.feed(html_text)
    parser.close()

    # Locate candidate containers
    candidates: list[_DOMNode] = []

    def walk(n: _DOMNode) -> None:
        if _is_hidden_or_noise(n):
            return
        if n.tag in CONTAINER_TAGS:
            candidates.append(n)
        for c in n.children:
            walk(c)

    walk(parser.root)

    # First prefer <article> or <main> with substantial text
    best_blocks: list[tuple[str, str]] = []
    best_score = 0.0

    for cand in candidates:
        if cand.tag in ("article", "main") or cand.attrs.get("role", "").lower() == "main":
            score, blocks = _score_container(cand)
            if len(blocks) >= 3 and score > best_score:
                best_score = score
                best_blocks = blocks

    # Otherwise score all containers and pick the richest specific block
    if not best_blocks:
        for cand in candidates:
            score, blocks = _score_container(cand)
            # Slightly prefer narrower containers over <body> when scores are nearly identical
            if cand.tag == "body":
                score *= 0.85
            if score > best_score:
                best_score = score
                best_blocks = blocks

    # Final fallback: collect across entire document
    if not best_blocks:
        _collect_blocks(parser.root, best_blocks)

    # Deduplicate consecutive identical paragraphs and split huge blocks
    paragraphs: list[str] = []
    seen_last = ""
    h1_title = ""
    for tag, txt in best_blocks:
        if tag == "h1" and not h1_title:
            h1_title = txt
        if txt == seen_last:
            continue
        seen_last = txt
        paragraphs.extend(split_long_paragraph(txt))

    page_title = (
        h1_title
        or parser.og_title
        or _normalize_ws("".join(parser.title_parts))
        or urlparse(url).netloc
        or "Web Article"
    )
    return {
        "title": page_title,
        "url": url,
        "paragraphs": paragraphs,
    }


def fetch_and_extract_url(url: str, timeout: float = 20.0) -> dict[str, Any]:
    clean_url = url.strip()
    if not clean_url:
        raise ValueError("URL is required")
    if not re.match(r"^https?://", clean_url, re.I):
        clean_url = "https://" + clean_url

    parsed = urlparse(clean_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Invalid http/https URL")

    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }

    with httpx.Client(timeout=timeout, follow_redirects=True, headers=headers) as client:
        with client.stream("GET", clean_url) as resp:
            if resp.status_code >= 400:
                raise RuntimeError(f"Page returned HTTP {resp.status_code}")
            ctype = (resp.headers.get("content-type") or "").lower()
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_bytes():
                total += len(chunk)
                if total > MAX_HTML_BYTES:
                    break
                chunks.append(chunk)
            final_url = str(resp.url)
            encoding = resp.encoding or "utf-8"

    raw_bytes = b"".join(chunks)
    text_body = raw_bytes.decode(encoding, errors="replace")

    if "text/plain" in ctype or "text/markdown" in ctype:
        res = extract_paragraphs_from_text(text_body, title=parsed.netloc)
        res["url"] = final_url
        return res

    res = extract_from_html(text_body, url=final_url)
    if not res["paragraphs"]:
        raise RuntimeError(
            "No readable article text found (the site may require JavaScript/login). "
            "Tip: paste the text directly, or use 'Save to Queue' from Brave on desktop."
        )
    return res
