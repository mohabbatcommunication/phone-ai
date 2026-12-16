// Phone AI hidden free server (Cloudflare Worker)
// Gemini key yahan code mein NAHI hai — Cloudflare secret GEMINI_API_KEY mein rehti hai.
//
// Do raste:
//  1) Aam chat (purana):  POST {"prompt":"..."}
//     -> {"text":"..."}
//  2) Browser Agent (naya): POST {"mode":"browse","prompt":"fish audio ai search karo aur batao login kaise hoga"}
//     -> server khud web par search karta hai, page padhta hai, phir Gemini
//        usi asal jankari se Roman Hinglish mein jawab banata hai.
//     -> {"text":"...","usedWeb":true,"sources":[{"title":"...","url":"https://..."}]}
//  3) Live steps (app ye teen tukde ek-ek karke chalata hai, taaki Sami ko
//     screen par dikhe ki search hua, ye page khula, ye mila):
//     {"mode":"browse_search","prompt":"...","context":"pichli baat"}
//       -> {"query":"...","results":[{"title","url","snippet"}]}
//     {"mode":"browse_read","prompt":"...","results":[...]}
//       -> {"pages":[{"title","url","text"}]}
//     {"mode":"browse_answer","prompt":"...","context":"pichli baat","pages":[...]}
//       -> {"text":"...","usedWeb":true,"sources":[...]}
//
// Deploy: Cloudflare dashboard -> Workers -> phone-ai-server -> Edit code ->
// is poori file ka code paste karo -> Deploy. Secret GEMINI_API_KEY waisa hi
// rahega, use chhedna nahi hai. Koi naya secret/plan/card nahi chahiye.
const ALLOWED_ORIGIN = "https://mohabbatcommunication.github.io";
const hits = new Map();

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Phone-AI-App",
    "Content-Type": "application/json",
  };
}

function json(origin, obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: cors(origin) });
}

/* ---------- chhote helper ---------- */
function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, function (m, n) { try { return String.fromCodePoint(+n); } catch (e) { return " "; } });
}
function stripTags(html) {
  return decodeEntities(String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ").trim();
}
async function fetchText(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, ms || 9000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        "Accept-Language": "hi-IN,hi;q=0.9,en-IN;q=0.8,en;q=0.7",
      },
    });
    const type = res.headers.get("content-type") || "";
    if (!res.ok || !/(text|html|xml|json)/i.test(type)) return { url: res.url || url, html: "", status: res.status };
    const raw = await res.text();
    return { url: res.url || url, html: raw.slice(0, 400000), status: res.status };
  } catch (e) {
    return { url: url, html: "", status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/* Sirf public http/https page kholo — ghar ke andar wale address kabhi nahi. */
function isPublicUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const p = host.split(".").map(Number);
      if (p[0] === 10 || p[0] === 127 || p[0] === 0) return false;
      if (p[0] === 192 && p[1] === 168) return false;
      if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
      if (p[0] === 169 && p[1] === 254) return false;
    }
    if (host.indexOf(":") !== -1) return false;
    return true;
  } catch (e) { return false; }
}

/* Order se asal search shabd nikalo: "fish audio ai search karo aur batao
   login kaise hoga" -> "fish audio ai login". */
function browseQuery(prompt) {
  let q = " " + String(prompt || "").toLowerCase() + " ";
  const urlMatch = q.match(/https?:\/\/[^\s]+/);
  if (urlMatch) q = q.replace(urlMatch[0], " ");
  q = q
    .replace(/\b(browser|chrome|safari|google|web|internet|online|phone ai|hey ai|bhai|bro)\b/g, " ")
    .replace(/\b(search karo|search kar do|search|dhundho|dhoondho|khojo|dekho|dekh kar|batao|bata do|jankari|jaankari|information|info|karo|kar do|aur|phir|par|pe|mein|me|ka|ki|ke|ko|se|hai|hoga|kaise|kya|mujhe|mera|mere|please|zara|ek|is|ye|yeh|wo|woh|wala|wali|site|page|website)\b/g, " ")
    .replace(/[^a-z0-9\u0900-\u097F .+-]/g, " ")
    .replace(/\s+/g, " ").trim();
  return q.slice(0, 160) || String(prompt || "").slice(0, 160);
}

function ddgRealUrl(href) {
  const h = decodeEntities(href || "");
  const m = h.match(/[?&]uddg=([^&]+)/);
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return ""; } }
  if (h.indexOf("//") === 0) return "https:" + h;
  return h;
}

/* Free web search, bina kisi key ke. Cloudflare se kuch search site jawab
   nahi deti / rok deti hain, isliye kai raste ek-ek karke try hote hain:
   Mojeek, DuckDuckGo Lite, DuckDuckGo HTML, Bing HTML, Bing RSS, Brave,
   Ecosia, Yahoo, DuckDuckGo Instant Answer, Wikipedia. Ek fail ho to dusra.
   Phir bhi khaali rahe to Gemini google_search grounding try hota hai.
   Har raste ka haal debug mein jaata hai taaki app dusra rasta le sake. */
async function webSearch(query, apiKey) {
  const results = [];
  const seen = new Set();
  const debug = [];
  function add(title, url, snippet) {
    url = ddgRealUrl(String(url || "").trim());
    if (!url || !isPublicUrl(url) || seen.has(url)) return;
    if (/duckduckgo\.com|bing\.com\/search|google\.com\/search|brave\.com\/search|mojeek\.com\/search|ecosia\.org\/search|search\.yahoo\.com/.test(url)) return;
    const t = stripTags(title).slice(0, 140);
    if (t.length < 3) return;
    seen.add(url);
    results.push({ title: t, url: url, snippet: stripTags(snippet).slice(0, 320) });
  }
  async function trySource(name, url, parse) {
    if (results.length >= 5) return;
    const before = results.length;
    const page = await fetchText(url, 8000);
    let status = page ? page.status : 0;
    if (page && page.html) { try { parse(page.html); } catch (e) {} }
    debug.push({ source: name, status: status, found: results.length - before });
  }
  const q = encodeURIComponent(query);

  await trySource("mojeek", "https://www.mojeek.com/search?q=" + q, function (html) {
    let m; const re = /<a[^>]+class="[^"]*\btitle\b[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,500}?(?:<p[^>]+class="[^"]*\bs\b[^"]*"[^>]*>([\s\S]*?)<\/p>)?/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[2], m[1], m[3] || "");
    if (!results.length) { const re2 = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
      while ((m = re2.exec(html)) && results.length < 6) add(m[2], m[1], ""); }
  });

  await trySource("ddg-lite", "https://lite.duckduckgo.com/lite/?q=" + q, function (html) {
    let m; const re = /<a[^>]+class='result-link'[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,500}?class='result-snippet'[^>]*>([\s\S]*?)<\/td>/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[2], m[1], m[3]);
    if (!results.length) { const re2 = /<a[^>]+href="([^"]+)"[^>]*class='result-link'[^>]*>([\s\S]*?)<\/a>/g;
      while ((m = re2.exec(html)) && results.length < 6) add(m[2], m[1], ""); }
  });

  await trySource("ddg-html", "https://html.duckduckgo.com/html/?q=" + q, function (html) {
    let m; const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,600}?class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[2], m[1], m[3]);
    if (!results.length) { const re2 = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
      while ((m = re2.exec(html)) && results.length < 6) add(m[2], m[1], ""); }
  });

  await trySource("bing-html", "https://www.bing.com/search?q=" + q + "&count=10", function (html) {
    let m; const re = /<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,800}?(?:<p[^>]*>([\s\S]*?)<\/p>)?/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[2], m[1], m[3] || "");
  });

  await trySource("bing-rss", "https://www.bing.com/search?format=rss&q=" + q, function (html) {
    let m; const re = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<description>([\s\S]*?)<\/description>[\s\S]*?<\/item>/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[1], m[2].trim(), m[3]);
  });

  await trySource("brave", "https://search.brave.com/search?q=" + q, function (html) {
    let m; const re = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>[\s\S]{0,300}?class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/div>/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[2], m[1], "");
    if (!results.length) { const re2 = /href="(https?:\/\/[^"]+)"[^>]*>\s*<span[^>]*>([^<]{8,140})<\/span>/g;
      while ((m = re2.exec(html)) && results.length < 6) add(m[2], m[1], ""); }
  });

  await trySource("ecosia", "https://www.ecosia.org/search?q=" + q, function (html) {
    let m; const re = /<a[^>]+class="[^"]*result-title[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re.exec(html)) && results.length < 6) add(m[2], m[1], "");
  });

  await trySource("yahoo", "https://search.yahoo.com/search?p=" + q, function (html) {
    let m; const re = /<h3[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re.exec(html)) && results.length < 6) {
      let u = decodeEntities(m[1]); const ru = u.match(/\/RU=([^/]+)\//);
      if (ru) { try { u = decodeURIComponent(ru[1]); } catch (e) {} }
      add(m[2], u, "");
    }
  });

  if (results.length < 3) {
    await trySource("ddg-api", "https://api.duckduckgo.com/?q=" + q + "&format=json&no_html=1&skip_disambig=1", function (html) {
      const data = JSON.parse(html);
      if (data.AbstractURL) add(data.Heading || query, data.AbstractURL, data.AbstractText || "");
      (data.RelatedTopics || []).forEach(function (t) {
        if (t.FirstURL && t.Text) add(t.Text.split(" - ")[0], t.FirstURL, t.Text);
        (t.Topics || []).forEach(function (x) { if (x.FirstURL && x.Text) add(x.Text.split(" - ")[0], x.FirstURL, x.Text); });
      });
    });
  }

  if (results.length < 3) {
    await trySource("wikipedia", "https://en.wikipedia.org/w/api.php?action=opensearch&limit=5&namespace=0&format=json&search=" + q, function (html) {
      const data = JSON.parse(html);
      (data[1] || []).forEach(function (title, i) { add(title, (data[3] || [])[i], (data[2] || [])[i] || ""); });
    });
  }

  /* Aakhiri rasta: Gemini google_search grounding (wahi secret key).
     Free tier par na chale to chup chaap chhod do, usi par nirbhar nahi. */
  if (results.length < 3 && apiKey) {
    const before = results.length;
    let status = 0;
    try {
      const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Search the web for: " + query + ". List the best sources." }] }],
          tools: [{ google_search: {} }],
        }),
      });
      status = res.status;
      const data = await res.json().catch(function () { return {}; });
      const meta = data && data.candidates && data.candidates[0] && data.candidates[0].groundingMetadata;
      ((meta && meta.groundingChunks) || []).forEach(function (c) {
        if (c.web && c.web.uri) add(c.web.title || c.web.uri, c.web.uri, "");
      });
    } catch (e) {}
    debug.push({ source: "gemini-grounding", status: status, found: results.length - before });
  }

  return { results: results.slice(0, 6), debug: debug };
}

async function gemini(apiKey, systemText, userText) {
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{ role: "user", parts: [{ text: userText }] }],
    }),
  });
  const data = await res.json().catch(function () { return {}; });
  if (!res.ok) return { error: res.status };
  const text = (data && data.candidates && data.candidates[0] && data.candidates[0].content &&
    data.candidates[0].content.parts || []).map(function (p) { return p.text || ""; }).join("").trim();
  return { text: text };
}

const BASE_SYSTEM = "Tum Phone AI ho, Sami ka personal assistant. Roman Hinglish mein dost jaise jawab do, chhota aur saaf. Full free rule: kabhi paisa, card ya paid plan mat maango.";

/* Browser Agent live steps ke liye teen tukde:
   browse_search -> kya mila, browse_read -> page padha, browse_answer -> jawab.
   Ek saath wala purana "browse" mode bhi chalta hai. */
async function browseSearch(prompt, apiKey) {
  const directUrls = (String(prompt).match(/https?:\/\/[^\s)]+/g) || []).filter(isPublicUrl).slice(0, 2);
  const query = browseQuery(prompt);
  let searchDebug = [];
  let results = directUrls.map(function (u) { return { title: u, url: u, snippet: "" }; });
  if (results.length < 3) {
    const found = await webSearch(query, apiKey);
    searchDebug = found.debug;
    for (const r of found.results) {
      if (!results.some(function (x) { return x.url === r.url; })) results.push(r);
      if (results.length >= 5) break;
    }
  }
  return { query: query, results: results, searchDebug: searchDebug,
    reason: results.length ? "" : "Web search ke saare raste khaali aaye (search site Cloudflare se rok rahi hain). App dusra rasta le: seedha site ka button do ya brain se jawab do." };
}

async function browseRead(results) {
  const pages = [];
  for (const r of (results || []).slice(0, 3)) {
    if (!r || !isPublicUrl(r.url || "")) continue;
    const page = await fetchText(r.url, 9000);
    if (page && isPublicUrl(page.url)) {
      const text = stripTags(page.html);
      if (text.length > 120) {
        const titleMatch = page.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        pages.push({
          title: (titleMatch ? stripTags(titleMatch[1]) : r.title).slice(0, 140) || r.title,
          url: page.url,
          text: text.slice(0, 3500),
        });
        continue;
      }
    }
    if (r.snippet) pages.push({ title: r.title, url: r.url, text: String(r.snippet).slice(0, 600) });
  }
  return pages;
}

async function browseFinalAnswer(apiKey, prompt, context, pages) {
  const sources = pages.map(function (p) { return { title: p.title, url: p.url }; });
  const usedWeb = pages.length > 0;
  const system = BASE_SYSTEM +
    " Tum Browser Agent bhi ho: tumne web par search karke page padhe hain." +
    " Sami se baat-cheet chal rahi hai — pichli baat yaad rakh kar aage ka kaam karo, jaise wo bole ab isme se ye wala kholo, iska matlab batao, aur dhundho." +
    " Jawab web jankari aur pichli baat par rakho, apni taraf se nayi baat mat banao." +
    " Jahan koi baat kisi source se aayi ho wahan [1], [2] jaisa number lagao." +
    " Login/sign-up kaise hoga poochha jaye to step-by-step batao, aur saaf bolo ki asal site kholne ka button neeche diya hai aur password/OTP wahan Sami khud daalega — password kabhi mat maango." +
    " Likhne ka kaam mile (story/title/description/tags/caption) to wahi likh kar do." +
    " Jawab kaam ka aur saaf rakho, zyada lamba nahi.";
  const ctx = context ? "\n\nPichli baat-cheet (yaad rakho):\n" + String(context).slice(0, 3000) : "";
  const userText = usedWeb
    ? "Sami ka order: " + prompt + ctx + "\n\nWeb se mili jankari:\n" +
      pages.map(function (p, i) {
        return "[" + (i + 1) + "] " + p.title + " (" + p.url + ")\n" + p.text;
      }).join("\n\n") +
      "\n\nIsi jankari se Roman Hinglish mein jawab do."
    : "Sami ka order: " + prompt + ctx +
      "\n\nWeb search se is baar koi page nahi khula. Saaf bolo ki web par jankari nahi mili, phir pichli baat aur aam jankari se madad karo aur bolo ki asal site ka button neeche hai.";
  const out = await gemini(apiKey, system, userText.slice(0, 16000));
  if (out.error) return { error: out.error };
  return {
    text: out.text || "Bhai, web par dekha lekin jawab taiyar nahi ho paya. Ek baar phir bolo.",
    usedWeb: usedWeb,
    sources: sources,
  };
}

async function browseAnswer(apiKey, prompt, context) {
  const found = await browseSearch(prompt, apiKey);
  const pages = await browseRead(found.results);
  const out = await browseFinalAnswer(apiKey, prompt, context, pages);
  if (out.error) return out;
  out.query = found.query;
  out.steps = ["Web par search kiya: " + found.query]
    .concat(pages.map(function (p) { return "Page padha: " + p.title; }));
  return out;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (request.method !== "POST") return json(origin, { error: "POST only" }, 405);
    const isAndroidApp = request.headers.get("X-Phone-AI-App") === "android";
    if (origin !== ALLOWED_ORIGIN && !isAndroidApp) return json(origin, { error: "Not allowed" }, 403);

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter(function (t) { return now - t < 60000; });
    if (recent.length >= 20) return json(origin, { error: "Thoda ruko bhai, ek minute mein bahut sawaal ho gaye. Kal phir chalega, paisa nahi lagega." }, 429);
    recent.push(now);
    hits.set(ip, recent);

    let body;
    try { body = await request.json(); } catch (e) { return json(origin, { error: "Galat request" }, 400); }
    const prompt = String(body.prompt || "").slice(0, 4000);
    if (!prompt) return json(origin, { error: "Sawaal khaali hai" }, 400);
    const apiKey = String(env.GEMINI_API_KEY || "").replace(/[^\x21-\x7E]/g, "");
    if (!apiKey) return json(origin, { error: "Server par key lagi nahi hai" }, 500);

    const context = String(body.context || "").slice(0, 3000);
    if (body.mode === "browse_search") {
      const found = await browseSearch(prompt, apiKey);
      return json(origin, { query: found.query, results: found.results, searchDebug: found.searchDebug, reason: found.reason });
    }
    if (body.mode === "browse_read") {
      const pages = await browseRead(Array.isArray(body.results) ? body.results : []);
      return json(origin, { pages: pages });
    }
    if (body.mode === "browse_answer") {
      const pages = (Array.isArray(body.pages) ? body.pages : []).slice(0, 3).map(function (p) {
        return { title: String(p.title || "").slice(0, 140), url: String(p.url || ""), text: String(p.text || "").slice(0, 3500) };
      }).filter(function (p) { return isPublicUrl(p.url); });
      const out = await browseFinalAnswer(apiKey, prompt, context, pages);
      if (out.error) return json(origin, { error: "Free limit khatm ho gayi lagti hai bhai, kal phir chalega. Paisa nahi lagega. (code " + out.error + ")" }, 502);
      return json(origin, { text: out.text, usedWeb: out.usedWeb, sources: out.sources });
    }
    if (body.mode === "browse") {
      const out = await browseAnswer(apiKey, prompt, context);
      if (out.error) return json(origin, { error: "Free limit khatm ho gayi lagti hai bhai, kal phir chalega. Paisa nahi lagega. (code " + out.error + ")" }, 502);
      return json(origin, { text: out.text, usedWeb: out.usedWeb, sources: out.sources, query: out.query, steps: out.steps });
    }

    const out = await gemini(apiKey, BASE_SYSTEM, prompt);
    if (out.error) return json(origin, { error: "Free limit khatm ho gayi lagti hai bhai, kal phir chalega. Paisa nahi lagega. (code " + out.error + ")" }, 502);
    return json(origin, { text: out.text || "" });
  },
};
