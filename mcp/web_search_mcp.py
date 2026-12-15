"""MCP server providing fast, reliable web search, news search, image search, and webpage fetching for Eye Studio / LM Studio."""

from __future__ import annotations

import asyncio
import json
import re
from typing import Literal
from urllib.parse import parse_qs, unquote, urlparse

import httpx
from bs4 import BeautifulSoup
from mcp.server.fastmcp import FastMCP

mcp = FastMCP(
    name="web-search",
    instructions=(
        "Fast live internet search, news search, image search, and webpage reading.\n"
        "- Use web_search for facts, articles, definitions, and documentation. Keep queries short (2-5 words).\n"
        "- Use image_search when the user wants real pictures/photos from the internet. "
        "Embed images in your reply using Markdown: ![description](image_url) (prefer Thumbnail URL if Image URL is unverified) and cite [Source](URL).\n"
        "- Use news_search for recent news.\n"
        "- Use fetch_webpage to read the full content of a promising URL from search results."
    ),
    log_level="WARNING",
)

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
    "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
}

_STRIP_TAGS = ("script", "style", "noscript", "svg", "iframe", "canvas", "template")
_BOILERPLATE_TAGS = ("nav", "footer", "aside")
_CYRILLIC_RE = re.compile(r"[а-яА-ЯёЁ]")


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def _resolve_region(query: str, region: str | None) -> str:
    reg = (region or "").strip().lower()
    if reg and reg not in ("auto", "wt-wt"):
        return reg
    return "ru-ru" if _CYRILLIC_RE.search(query) else "us-en"


def _make_client(timeout: float = 6.5) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        headers=_HEADERS,
        follow_redirects=True,
        timeout=httpx.Timeout(timeout, connect=min(3.5, timeout)),
    )


def _format_text_results(results: list[dict], *, is_news: bool = False) -> str:
    if not results:
        return "No results found."

    lines: list[str] = []
    for idx, item in enumerate(results, start=1):
        title = (item.get("title") or "Untitled").strip()
        url = (item.get("href") or item.get("url") or "").strip()
        snippet = (item.get("body") or item.get("snippet") or "").strip()
        lines.append(f"[{idx}] {title}")
        if is_news:
            meta_parts = [str(p) for p in (item.get("source"), item.get("date")) if p]
            if meta_parts:
                lines.append(f"Source/Date: {' | '.join(meta_parts)}")
        if url:
            lines.append(f"URL: {url}")
        if snippet:
            lines.append(f"Snippet: {snippet}")
        lines.append("")
    return "\n".join(lines).strip()


def _extract_html_text(html: str) -> tuple[str, str]:
    soup = BeautifulSoup(html, "lxml")
    title = soup.title.get_text(" ", strip=True) if soup.title else ""

    for tag in soup.find_all(_STRIP_TAGS):
        tag.decompose()

    root = soup.find("main") or soup.find("article") or soup.body or soup
    if root in (soup.body, soup):
        for tag in root.find_all(_BOILERPLATE_TAGS):
            tag.decompose()

    raw_text = root.get_text(separator="\n")
    cleaned_lines = [re.sub(r"[ \t]+", " ", line).strip() for line in raw_text.splitlines()]
    text = "\n".join(line for line in cleaned_lines if line)
    return title, text


def _unwrap_ddg_href(href: str) -> str:
    href = (href or "").strip()
    if href.startswith("//"):
        href = "https:" + href
    if "uddg=" in href:
        qs = parse_qs(urlparse(href).query)
        if qs.get("uddg"):
            return unquote(qs["uddg"][0])
    return href


async def _search_ddg_html(
    client: httpx.AsyncClient,
    query: str,
    max_results: int,
    region: str,
    timelimit: str | None,
) -> list[dict]:
    params: dict[str, str] = {"q": query, "kl": region}
    if timelimit in ("d", "w", "m", "y"):
        params["df"] = timelimit
    try:
        r = await client.get("https://html.duckduckgo.com/html/", params=params)
        if r.status_code != 200:
            return []
        soup = BeautifulSoup(r.text, "lxml")
        out: list[dict] = []
        for card in soup.select(".result"):
            a = card.select_one("a.result__a")
            if not a or not a.get("href"):
                continue
            href = _unwrap_ddg_href(a["href"])
            if not href.startswith(("http://", "https://")) or "duckduckgo.com/y.js" in href:
                continue
            title = a.get_text(" ", strip=True)
            sn_el = card.select_one(".result__snippet")
            snippet = sn_el.get_text(" ", strip=True) if sn_el else ""
            out.append({"title": title, "href": href, "body": snippet})
            if len(out) >= max_results:
                break
        return out
    except Exception:
        return []


async def _search_ddg_lite(
    client: httpx.AsyncClient,
    query: str,
    max_results: int,
    region: str,
) -> list[dict]:
    try:
        r = await client.post("https://lite.duckduckgo.com/lite/", data={"q": query, "kl": region})
        if r.status_code != 200:
            return []
        soup = BeautifulSoup(r.text, "lxml")
        links = soup.select("a.result-link")
        snippets = soup.select("td.result-snippet")
        out: list[dict] = []
        for idx, a in enumerate(links):
            href = _unwrap_ddg_href(a.get("href", ""))
            if not href.startswith(("http://", "https://")):
                continue
            sn = snippets[idx].get_text(" ", strip=True) if idx < len(snippets) else ""
            out.append({"title": a.get_text(" ", strip=True), "href": href, "body": sn})
            if len(out) >= max_results:
                break
        return out
    except Exception:
        return []


async def _search_bing_news_rss(
    client: httpx.AsyncClient,
    query: str,
    max_results: int,
    region: str,
) -> list[dict]:
    mkt = "ru-RU" if region.startswith("ru") else "en-US"
    try:
        r = await client.get(
            "https://www.bing.com/news/search",
            params={"q": query, "format": "rss", "mkt": mkt},
        )
        if r.status_code != 200:
            return []
        soup = BeautifulSoup(r.text, "xml")
        out: list[dict] = []
        for item in soup.find_all("item"):
            title = (item.title.text if item.title else "").strip()
            link = (item.link.text if item.link else "").strip()
            if "url=" in link:
                qs = parse_qs(urlparse(link).query)
                if qs.get("url"):
                    link = unquote(qs["url"][0])
            desc = (item.description.text if item.description else "").strip()
            pub = (item.pubDate.text if item.pubDate else "").strip()
            src_el = item.find("News:Source") or item.find("source")
            src = src_el.text.strip() if src_el else ""
            if title and link:
                out.append({"title": title, "url": link, "snippet": desc, "source": src, "date": pub})
            if len(out) >= max_results:
                break
        return out
    except Exception:
        return []


async def _search_bing_images(
    client: httpx.AsyncClient,
    query: str,
    max_results: int,
    region: str,
) -> list[dict]:
    mkt = "ru-RU" if region.startswith("ru") else "en-US"
    try:
        r = await client.get(
            "https://www.bing.com/images/async",
            params={
                "q": query,
                "first": 1,
                "count": min(20, max_results + 6),
                "async": "content",
                "mmasync": 1,
                "mkt": mkt,
            },
        )
        if r.status_code != 200:
            return []
        soup = BeautifulSoup(r.text, "lxml")
        out: list[dict] = []
        seen: set[str] = set()
        for a in soup.select("a.iusc"):
            try:
                m = json.loads(a.get("m", "{}"))
            except Exception:
                continue
            murl = (m.get("murl") or "").strip()
            turl = (m.get("turl") or "").strip()
            purl = (m.get("purl") or "").strip()
            if not murl and not turl:
                continue
            key = (murl or turl).lower()
            if key in seen:
                continue
            seen.add(key)
            title = (m.get("t") or m.get("desc") or query).strip()
            dom = urlparse(purl).netloc if purl else ""
            out.append(
                {
                    "title": title,
                    "image": murl,
                    "thumbnail": turl,
                    "url": purl,
                    "source": dom,
                }
            )
            if len(out) >= max_results:
                break
        return out
    except Exception:
        return []


async def _check_image_reachable(client: httpx.AsyncClient, url: str) -> bool:
    if not url or not url.startswith(("http://", "https://")):
        return False
    try:
        resp = await client.head(url, timeout=1.8)
        if resp.status_code < 400:
            ct = resp.headers.get("content-type", "").lower()
            return (not ct) or ct.startswith("image/") or "octet-stream" in ct
    except Exception:
        pass
    return False


@mcp.tool()
async def web_search(
    query: str,
    max_results: int = 5,
    region: str = "auto",
    timelimit: Literal["d", "w", "m", "y"] | None = None,
) -> str:
    """Search the live internet quickly for information, facts, documentation, or websites.

    Args:
        query: Short search query (2-5 words works best).
        max_results: Number of results to return (1 to 15, default 5).
        region: 'auto' (auto-detect ru-ru/us-en), 'ru-ru', or 'us-en'.
        timelimit: Optional freshness filter: 'd' (day), 'w' (week), 'm' (month), 'y' (year).
    """
    query = query.strip()
    if not query:
        return "Error: search query must not be empty."

    limit = _clamp(max_results, 1, 15)
    reg = _resolve_region(query, region)

    async with _make_client(6.5) as client:
        results = await _search_ddg_html(client, query, limit, reg, timelimit)
        if not results:
            results = await _search_ddg_lite(client, query, limit, reg)
        if not results:
            results = await _search_bing_news_rss(client, query, limit, reg)

    if not results:
        return (
            f"No web results found for '{query}'. "
            "Try a simpler 2-3 word query, or inform the user if nothing is available."
        )
    return _format_text_results(results, is_news=False)


@mcp.tool()
async def news_search(
    query: str,
    max_results: int = 5,
    region: str = "auto",
    timelimit: Literal["d", "w", "m"] | None = None,
) -> str:
    """Search recent news articles on the internet.

    Args:
        query: News search query.
        max_results: Number of news items to return (1 to 15, default 5).
        region: 'auto' (auto-detect ru-ru/us-en), 'ru-ru', or 'us-en'.
        timelimit: Optional freshness filter: 'd' (day), 'w' (week), 'm' (month).
    """
    query = query.strip()
    if not query:
        return "Error: search query must not be empty."

    limit = _clamp(max_results, 1, 15)
    reg = _resolve_region(query, region)

    async with _make_client(6.5) as client:
        results = await _search_bing_news_rss(client, query, limit, reg)
        if not results:
            results = await _search_ddg_html(client, query, limit, reg, timelimit or "m")

    if not results:
        return f"No news results found for '{query}'."
    return _format_text_results(results, is_news=True)


@mcp.tool()
async def image_search(
    query: str,
    max_results: int = 5,
    region: str = "auto",
) -> str:
    """Search for real images/photos on the internet along with their source pages.

    Returns direct image URLs, reliable backup thumbnail URLs, ready-to-use Markdown
    image syntax (![alt](url)), and source page URLs so you can show images right in chat.

    Args:
        query: Short image search query (e.g. 'cyberpunk cat' or 'кот в очках').
        max_results: Number of image results to return (1 to 10, default 5).
        region: 'auto' (auto-detect ru-ru/us-en), 'ru-ru', or 'us-en'.
    """
    query = query.strip()
    if not query:
        return "Error: image search query must not be empty."

    limit = _clamp(max_results, 1, 10)
    reg = _resolve_region(query, region)

    async with _make_client(6.5) as client:
        results = await _search_bing_images(client, query, limit, reg)
        if not results:
            return f"No images found for '{query}'."

        checks = await asyncio.gather(
            *(_check_image_reachable(client, (item.get("image") or "").strip()) for item in results)
        )

    lines: list[str] = [
        "Tip: Show an image in your reply using Markdown ![description](Image URL), "
        "and cite the source page using [Source](Source URL). "
        "If Image URL is marked [unverified], prefer Thumbnail URL (always loads reliably).\n"
    ]
    for idx, (item, reachable) in enumerate(zip(results, checks), start=1):
        title = (item.get("title") or query).strip()
        safe_alt = re.sub(r"[\[\]\r\n]+", " ", title)[:80].strip() or "image"
        image_url = (item.get("image") or "").strip()
        thumb_url = (item.get("thumbnail") or "").strip()
        source_url = (item.get("url") or "").strip()
        source_domain = (item.get("source") or "").strip()

        chosen_url = image_url if (reachable and image_url) else (thumb_url or image_url)
        status_tag = "verified" if reachable else "unverified"

        lines.append(f"[{idx}] {title}")
        if source_url:
            src_label = f"{source_domain} — {source_url}" if source_domain else source_url
            lines.append(f"Source URL: {src_label}")
        if image_url:
            lines.append(f"Image URL ({status_tag}): {image_url}")
        if thumb_url:
            lines.append(f"Thumbnail URL (reliable): {thumb_url}")
        if chosen_url:
            lines.append(f"Markdown: ![{safe_alt}]({chosen_url})")
        lines.append("")

    return "\n".join(lines).strip()


@mcp.tool()
async def fetch_webpage(url: str, max_chars: int = 8000) -> str:
    """Fetch and extract readable text from a webpage URL.

    Args:
        url: Full http:// or https:// URL to read.
        max_chars: Maximum characters of extracted text to return (500 to 24000, default 8000).
    """
    url = url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return "Error: url must start with http:// or https://."

    limit = _clamp(max_chars, 500, 24000)
    try:
        async with _make_client(10.0) as client:
            resp = await client.get(url)
            if resp.status_code >= 400:
                return (
                    f"Cannot read {url} (HTTP {resp.status_code}). "
                    "Try a different URL from the search results or rely on the search snippet."
                )
    except Exception as exc:
        return f"Fetch error for {url}: {type(exc).__name__}. Try a different URL."

    content_type = resp.headers.get("content-type", "").lower()
    is_html = "html" in content_type or not content_type

    if is_html:
        title, text = _extract_html_text(resp.text)
    elif any(t in content_type for t in ("text/", "json", "xml", "javascript")):
        title, text = "", resp.text.strip()
    else:
        return f"Unsupported content-type '{content_type}' at {resp.url}"

    if not text:
        return f"No readable text extracted from {resp.url}."

    if len(text) > limit:
        text = text[:limit].rstrip() + "\n\n[Truncated]"

    header = f"URL: {resp.url}\n"
    if title:
        header += f"Title: {title}\n"
    return f"{header}\n{text}"


if __name__ == "__main__":
    mcp.run(transport="stdio")
