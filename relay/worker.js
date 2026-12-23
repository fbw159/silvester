// Cloudflare Worker „silvester“ – Speicher für https://fbw159.github.io/silvester/
// Merkt sich, wer was mitbringt, wer vegetarisch oder vegan isst und was schon eingekauft ist.
// Alles liegt in einem Durable Object (SQLite, kostenloser Plan). Es nimmt eine Änderung
// nach der anderen an, gleichzeitiges Eintragen überschreibt sich also nicht.
//
// Zugang: Die Seite schickt den Code aus dem Link (#k=...) im Header X-Zugang.
// Die Variable ZUGANG_SHA256 am Worker enthält nur dessen SHA-256.
// Namen stehen nur im Speicher, nicht in diesem öffentlichen Repo.

import { DurableObject } from "cloudflare:workers";

const HERKUNFT = ["https://fbw159.github.io"];
const SCHLUESSELWORT = /^[a-z0-9-]{1,30}$/;

const text = (x, max) => typeof x === "string"
  ? x.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
  : "";

export class Liste extends DurableObject {
  async lesen() {
    return (await this.ctx.storage.get("liste")) || { stand: 0, gaeste: [], eintraege: {}, einkauf: {} };
  }

  async schreiben(d) {
    d.stand += 1;
    await this.ctx.storage.put("liste", d);
    return d;
  }

  async person({ name, bringt, extra, veg }) {
    const d = await this.lesen();
    if (!d.gaeste.includes(name)) return null;
    const e = d.eintraege[name] || { bringt: [], extra: "", veg: false };
    if (bringt !== undefined) e.bringt = bringt;
    if (extra !== undefined) e.extra = extra;
    // true kommt von älteren, noch offenen Seiten: „vegan“ nicht überschreiben
    if (veg !== undefined) e.veg = veg === true ? e.veg || "vegetarisch" : veg;
    d.eintraege[name] = e;
    return this.schreiben(d);
  }

  async einkauf({ id, da }) {
    const d = await this.lesen();
    if (da) d.einkauf[id] = true; else delete d.einkauf[id];
    return this.schreiben(d);
  }

  // Gästeliste setzen. Einträge von Leuten, die auf der Liste bleiben, bleiben erhalten.
  async gaeste(namen) {
    const d = await this.lesen();
    d.gaeste = namen;
    for (const n of Object.keys(d.eintraege)) if (!namen.includes(n)) delete d.eintraege[n];
    return this.schreiben(d);
  }
}

async function zugangOk(code, soll) {
  if (!code || !soll) return false;
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  const ist = [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
  return ist === soll;
}

// Prüft eine Anfrage und gibt nur bekannte Felder weiter; null = ungültig.
function pruefen(pfad, b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  if (pfad === "/person") {
    const p = { name: text(b.name, 40) };
    if (!p.name) return null;
    if (b.bringt !== undefined) {
      if (!Array.isArray(b.bringt) || b.bringt.length > 20 || !b.bringt.every(x => typeof x === "string" && SCHLUESSELWORT.test(x))) return null;
      p.bringt = [...new Set(b.bringt)];
    }
    if (b.extra !== undefined) p.extra = text(b.extra, 160);
    if (b.veg !== undefined) p.veg = ["vegetarisch", "vegan"].includes(b.veg) ? b.veg : b.veg === true;
    return p;
  }
  if (pfad === "/einkauf") {
    return typeof b.id === "string" && SCHLUESSELWORT.test(b.id) ? { id: b.id, da: b.da === true } : null;
  }
  if (pfad === "/gaeste") {
    if (!Array.isArray(b.namen) || b.namen.length > 60) return null;
    const namen = [...new Set(b.namen.map(n => text(n, 40)).filter(Boolean))];
    return namen.length ? namen : null;
  }
  return null;
}

export default {
  async fetch(request, env) {
    const herkunft = request.headers.get("Origin");
    const cors = {
      "Access-Control-Allow-Origin": HERKUNFT.includes(herkunft) ? herkunft : HERKUNFT[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Zugang",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const antwort = (status, obj) => new Response(JSON.stringify(obj), {
      status,
      headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const pfad = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    if (pfad === "/") return antwort(200, { ok: true, dienst: "silvester" });
    if (!(await zugangOk(request.headers.get("X-Zugang"), env.ZUGANG_SHA256))) return antwort(401, { fehler: "zugang" });

    const liste = env.LISTE.get(env.LISTE.idFromName("silvester-2026"));
    if (request.method === "GET" && pfad === "/liste") return antwort(200, await liste.lesen());

    if (request.method === "POST" && ["/person", "/einkauf", "/gaeste"].includes(pfad)) {
      const roh = await request.text();
      if (roh.length > 4000) return antwort(413, { fehler: "zu gross" });
      let b;
      try { b = pruefen(pfad, JSON.parse(roh)); } catch (e) { b = null; }
      if (!b) return antwort(400, { fehler: "ungueltig" });
      const d = pfad === "/person" ? await liste.person(b) : pfad === "/einkauf" ? await liste.einkauf(b) : await liste.gaeste(b);
      return d ? antwort(200, d) : antwort(404, { fehler: "name unbekannt" });
    }
    return antwort(404, { fehler: "unbekannt" });
  },
};
