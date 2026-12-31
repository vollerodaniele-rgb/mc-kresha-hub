/* The relay (kresha-idea-box)
   ------------------------------------------------------------
   The studio's one server, a Cloudflare Worker on the free plan.
   It began as the MC Kresha idea box and now does everything the
   static sites cannot: idea boxes and client requests (as GitHub
   issues), bookings and call links, deliveries and transfers in
   R2, mail, Telegram, partner boards, offer codes, contacts, the
   morning checks and brief, the usage meter and the calendar feed.

   Secrets (set in the Worker's settings, never in code):
     GITHUB_TOKEN            fine-grained token: issues and contents
                             on the repos in SITES
     TELEGRAM_BOT_TOKEN      the bot that pings him
     TELEGRAM_CHAT_ID        his chat with it
     RESEND_API_KEY          mail
     MAIL_FROM, MAIL_TO      who mail comes from, where his copies go
     CF_ANALYTICS_TOKEN      read only, for the usage meter
   ------------------------------------------------------------ */

const SITES = {
  kresha: {
    repo: "vollerodaniele-rgb/mc-kresha-hub", label: "idea",
    name: "idea on Last Chapter", url: "https://kresha.noiraunoir.com/admin.html"
  },
  sakasidea: {
    repo: "vollerodaniele-rgb/sakas-idea", label: "idea",
    name: "idea in the Sakas idea box", url: "https://sakasidea.noiraunoir.com/admin.html"
  },
  // every client portal shares one repo; the client is a second label,
  // so adding a client needs no change here at all
  clients: {
    repo: "vollerodaniele-rgb/clients", label: "idea",
    name: "client request", url: "https://noiraunoir.com",
    perClient: true
  },
  // a standalone idea box; the box name is a second label so boxes
  // never see each other
  box: {
    repo: "vollerodaniele-rgb/clients", label: "idea",
    name: "idea", url: "https://noiraunoir.com",
    perClient: true, clientWord: "box"
  },
  // someone picking a package on a proposal
  proposal: {
    repo: "vollerodaniele-rgb/clients", label: "accepted",
    name: "PROPOSAL ACCEPTED", url: "https://noiraunoir.com",
    perClient: true, clientWord: "proposal", via: "the proposal", email: true
  },
  // a client tapping one of the shoot dates offered on their portal.
  // the client label is the same one a request carries, but the first
  // label is "shoot" and not "idea", so a picked date never turns up
  // on the requests wall or in the requests panel
  shoot: {
    repo: "vollerodaniele-rgb/clients", label: "shoot",
    name: "SHOOT DATE PICKED", url: "https://noiraunoir.com",
    perClient: true, via: "the portal", email: true
  }
};

// folder names only, which is also what the label is built from
const CLIENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const DEFAULT_SITE = "kresha";
const UPLOAD_BRANCH = "uploads";
const MAX_IMAGE_B64 = 3000000; // base64 chars, roughly 2.2 MB of image
const MAX_AUDIO_B64 = 3000000; // a minute of speech is far below this
const AUDIO_TYPES = {
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg"
};
const ALLOWED_ORIGINS = [
  "https://vollerodaniele-rgb.github.io",
  // sakas.noiraunoir.com is gone from DNS since 24 Sept; its portal is noiraunoir.com/sakas/
  "https://sakasidea.noiraunoir.com",
  "https://kresha.noiraunoir.com",
  "http://localhost:4173",
  "http://localhost:4174",
  "http://localhost:4175",
  "http://localhost:4177",
  "https://clients.noiraunoir.com",
  // the portal's home since September 2026; clients. only forwards here
  "https://noiraunoir.com",
  "https://www.noiraunoir.com",
  "https://proposal.noiraunoir.com",
  "http://localhost:4176"
];

/* ============ THE CALENDAR FEED ============ */
/* Everything with a time on it, as a calendar his phone subscribes to:
   every client's next shoot, every booked call, and the times offered
   in call links nobody has picked yet (marked tentative, so they do not
   block the day). Posts are left out; a phone calendar is for where to
   be, not what goes online.

   The address carries a long random key, kept in storage, and anyone
   holding the address can read the feed, so it is only ever shown in
   the admin. A new key makes the old address stop working. The feed is
   kept at the edge for ten minutes, so a phone asking often costs next
   to nothing. */
const FEED_KEY = "_calendar/feed.json";
const FEED_TTL = 600;
const FEED_TZ = "Europe/Brussels";

async function feedKey(env, fresh) {
  if (!fresh) {
    const held = await readRecord(env, FEED_KEY);
    if (held && held.key) return held.key;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const key = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await env.DELIVERIES.put(FEED_KEY, JSON.stringify({ key, made: new Date().toISOString() }));
  return key;
}

async function calendarLink(request, env, cors, fresh) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);
  const k = await feedKey(env, fresh);
  const https = new URL(request.url).origin + "/calendar.ics?k=" + k;
  return json({ https, webcal: https.replace(/^https:/, "webcal:") }, 200, cors);
}

/* Text inside a calendar line: commas, semicolons, backslashes and
   line breaks are escaped, and long lines folded at 75 characters. */
const icsText = (v) => String(v == null ? "" : v).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

function feedFold(line) {
  const out = [];
  let rest = line;
  while (rest.length > 74) { out.push(rest.slice(0, 74)); rest = " " + rest.slice(74); }
  out.push(rest);
  return out.join("\r\n");
}

// "2026-10-14" and "16:30" as a local calendar stamp, and the same moved on by minutes
function icsLocal(date, time, plusMinutes) {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = (time || "00:00").split(":").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, hh, mm + (plusMinutes || 0)));
  const two = (n) => String(n).padStart(2, "0");
  return t.getUTCFullYear() + two(t.getUTCMonth() + 1) + two(t.getUTCDate()) + "T" + two(t.getUTCHours()) + two(t.getUTCMinutes()) + "00";
}
const icsDay = (date, plusDays) => {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + (plusDays || 0)));
  return t.toISOString().slice(0, 10).replace(/-/g, "");
};

function icsEvent({ uid, date, time, minutes, summary, location, description, tentative }) {
  const lines = ["BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:" + new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z"];
  if (time) {
    lines.push("DTSTART;TZID=" + FEED_TZ + ":" + icsLocal(date, time));
    lines.push("DTEND;TZID=" + FEED_TZ + ":" + icsLocal(date, time, minutes || 60));
  } else {
    lines.push("DTSTART;VALUE=DATE:" + icsDay(date), "DTEND;VALUE=DATE:" + icsDay(date, 1));
  }
  lines.push("SUMMARY:" + icsText(summary));
  if (location) lines.push("LOCATION:" + icsText(location));
  if (description) lines.push("DESCRIPTION:" + icsText(description));
  if (tentative) lines.push("STATUS:TENTATIVE", "TRANSP:TRANSPARENT");
  lines.push("END:VEVENT");
  return lines.map(feedFold).join("\r\n");
}

async function serveCalendar(url, env, request, ctx) {
  if (!env.DELIVERIES) return new Response("storage is not connected", { status: 503 });
  const held = await readRecord(env, FEED_KEY);
  const asked = String(url.searchParams.get("k") || "");
  if (!held || !held.key || asked.length !== held.key.length || asked !== held.key) {
    return new Response("Not found", { status: 404 });
  }

  const kept = await edgeHit(request);
  if (kept) return kept;

  const events = [];
  // calls from two months back, so the phone keeps a little history
  const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);

  for (const b of await readBookings(env)) {
    if (!b.date || b.date < since) continue;
    // the feed is written in Brussels time; his phone shows it in his own
    const w = wallIn(callStart(b), FEED_TZ);
    events.push(icsEvent({
      uid: "call-" + (b.id || b.date + b.time) + "@noiraunoir.com",
      date: w.date, time: w.time, minutes: Number(b.minutes) || 30,
      summary: (b.via === "video" ? "Video call: " : "Call: ") + (b.name || "someone"),
      description: [b.meet ? "Join: " + b.meet : "", b.phone, b.email, b.note ? "\u201c" + b.note + "\u201d" : "", b.reels ? "Reels: " + (b.reels.count || "") + " " + (b.reels.date || "") : ""]
        .filter(Boolean).join("\n")
    }));
  }

  for (const inv of await listInvites(env)) {
    if (inv.booked || inv.mode === "hours") continue;
    for (const slot of inv.slots || []) {
      const date = typeof slot === "string" ? slot.slice(0, 10) : slot.date;
      const time = typeof slot === "string" ? slot.slice(11, 16) : slot.time;
      if (!date || date < since) continue;
      events.push(icsEvent({
        uid: "offer-" + (inv.id || inv.name) + "-" + date + (time || "") + "@noiraunoir.com",
        date, time, minutes: Number(inv.minutes) || 20, tentative: true,
        summary: "Offered to " + (inv.name || "someone") + "?",
        description: "One of the times in their call link. It goes when they pick one."
      }));
    }
  }

  for (const { name, plan } of await clientPlans(env)) {
    if (plan.rolling || plan.notice) continue; // the example portals
    const shoot = plan.nextShoot || {};
    if (!shoot.date) continue;
    events.push(icsEvent({
      uid: "shoot-" + name + "-" + shoot.date + "@noiraunoir.com",
      date: shoot.date, time: shoot.time || "", minutes: 180,
      summary: "Shoot: " + (plan.name || name),
      location: shoot.location || "",
      description: [shoot.focus, "https://noiraunoir.com/" + name + "/admin.html"].filter(Boolean).join("\n")
    }));
  }

  const body = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Noir au Noir//Studio calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Noir au Noir", "X-WR-TIMEZONE:" + FEED_TZ,
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M",
    "BEGIN:VTIMEZONE", "TZID:" + FEED_TZ,
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000",
    "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "END:VTIMEZONE",
    ...events,
    "END:VCALENDAR", ""
  ].join("\r\n");

  const res = new Response(body, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Cache-Control": "public, max-age=" + FEED_TTL,
      "Content-Disposition": 'inline; filename="noir-au-noir.ics"'
    }
  });
  edgeKeep(request, res.clone(), ctx);
  return res;
}

export default {
  /* Runs on the cron in wrangler.toml, not on a request. */
  async scheduled(event, env, ctx) {
    const fired = new Date(event.scheduledTime);

    /* One schedule, every ten minutes, instead of three fixed hours: the
       free plan counts schedules per account, and the site's publishing
       wants watching more often than once a day. The daily jobs below
       still run only in the first ten minutes of 05:00, 06:00 and 07:00
       UTC, exactly as when they had schedules of their own. */
    ctx.waitUntil(watchDeploys(env));
    ctx.waitUntil(watchUsage(env));
    ctx.waitUntil(retellIntake(env).catch((err) => console.log("intake retry failed:", String(err))));
    const hour = fired.getUTCHours();
    if (fired.getUTCMinutes() >= 10) return;

    /* The brief goes out at eight where HE is: the zone his call hours
       are set to, so a stretch abroad moves it along with him. */
    ctx.waitUntil((async () => {
      const tz = await callTz(env).catch(() => SHOOT_TZ);
      if (hourThere(tz) === 8) await morningBrief(env, weekdayThere(tz) === "Mon", tz);
    })());

    if (hour < 5 || hour > 7) return;

    /* Crons are UTC and Gent is not, so the reminders fire on two of
       them and only go out on the one where it is actually eight o'clock
       there. That is 06:00 UTC in summer and 07:00 in winter, and it
       stays right across the changeover without anybody editing it. */
    if (hourThere(SHOOT_TZ) === 8) {
      ctx.waitUntil(remindTomorrow(env));
      return;
    }

    ctx.waitUntil(healthCheck(env, fired.getUTCDay() === 1));
    // an expired transfer is unreachable but still costs storage, so
    // it is swept rather than left to accumulate forever
    ctx.waitUntil(sweepExpiredTransfers(env));
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      // uploads carry the key and the file type as headers, and a header
      // the browser has not been told about turns into a blocked request
      // that reports itself as a dropped connection
      "Access-Control-Allow-Headers": "Content-Type, X-Studio-Key, X-File-Type",
      "Access-Control-Max-Age": "86400"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    /* A flood is what turns a free bucket into a bill, so every address
       gets a budget by the minute. Reads are generous, because one
       portal page asks for a month of thumbnails at once and a family
       behind one office address should never notice this. Writes get
       less: a person pressing a button, or one gallery being uploaded.

       Guarded, so the worker still runs if it is deployed without the
       limiters bound. */
    const budget = (request.method === "GET" || request.method === "HEAD")
      ? env.READ_RATE : env.WRITE_RATE;

    if (budget) {
      const who = request.headers.get("CF-Connecting-IP") || "nowhere";
      try {
        const { success } = await budget.limit({ key: who });
        if (!success) {
          return json({ error: "too many requests in a minute. Wait a moment and try again." }, 429, cors);
        }
      } catch (err) {
        // a limiter that breaks must not take the studio down with it
        console.log("rate limit check failed:", String(err));
      }
    }

    // Reading the wall goes through here too. Anonymous browsers only
    // get 60 GitHub calls an hour per address, which a shared office or
    // mobile network burns through quickly; the token we hold is good
    // for 5000, so the visitor never sees a rate limit.
    if (request.method === "GET" || request.method === "HEAD") {
      const url = new URL(request.url);
      // GitHub serves uploaded audio as text/plain with sniffing off,
      // so browsers refuse to play it. We hand it back properly typed.
      if (url.pathname === "/audio") return serveAudio(url, env);
      if (url.pathname === "/telegram-setup") return telegramSetup(env, cors);
      if (url.pathname === "/telegram-hook") return telegramHookSetup(request, env, cors);
      if (url.pathname === "/mail-setup") return mailSetup(env, cors);
      if (url.pathname === "/delivery") return listDelivery(url, env, cors);
      if (url.pathname === "/file") return serveDelivery(url, env, request, ctx);
      if (url.pathname === "/thumb") return serveThumb(url, env, request, ctx);
      if (url.pathname === "/transfer") return readTransfer(url, env, cors);
      if (url.pathname === "/transfer/file") return serveTransferFile(url, env, ctx, request);
      if (url.pathname === "/transfers") return listTransfers(request, url, env, cors);
      if (url.pathname === "/call/slots") return openSlots(env, ctx, cors);
      if (url.pathname === "/call/booking") return readBookingToMove(url, env, cors);
      if (url.pathname === "/call/invite") return readInvite(url, env, cors);
      if (url.pathname === "/ref") return readPartner(url, env, cors);
      if (url.pathname === "/ref/board") return readBoard(url, env, cors);
      if (url.pathname === "/code") return checkCode(url, env, cors);
      if (url.pathname === "/codes") return listCodes(request, url, env, cors);
      if (url.pathname === "/people") return listPeople(request, url, env, cors);
      if (url.pathname === "/gear") return readGear(request, env, cors);
      if (url.pathname === "/desk") return readDesk(request, env, cors);
      if (url.pathname === "/paper") return readPaper(url, env, cors);
      if (url.pathname === "/papers") return listPapers(request, env, cors);
      if (url.pathname === "/papers/signed") return readSigned(request, url, env, cors);
      if (url.pathname === "/notes") return readNotes(url, env, cors);
      if (url.pathname === "/call/video") return videoOffered(env, cors);
      if (url.pathname === "/video/link") return readVideoLink(request, env, cors);
      if (url.pathname === "/key") return keyInfo(request, env, cors);
      if (url.pathname === "/calendar.ics") return serveCalendar(url, env, request, ctx);
      if (url.pathname === "/calendar/link") return calendarLink(request, env, cors, false);
      if (url.pathname === "/usage") return usageFor(request, env, cors);
      if (url.pathname === "/refs") return listPartners(request, url, env, cors);
      if (url.pathname === "/call/list") return listCalls(request, url, env, cors);
      return listIdeas(url, env, cors);
    }

    if (request.method !== "POST") {
      return json({ error: "POST or GET only" }, 405, cors);
    }

    // Telegram itself, delivering what he typed or tapped in the bot
    if (new URL(request.url).pathname === "/telegram") {
      return telegramUpdate(request, env);
    }

    // the one endpoint that sends mail to an address chosen by the
    // caller, so it is the one endpoint that has to prove who is asking
    if (new URL(request.url).pathname === "/welcome") {
      return sendWelcome(request, env, cors);
    }

    if (new URL(request.url).pathname === "/seen") {
      return recordSeen(request, env, ctx, cors);
    }

    if (new URL(request.url).pathname === "/idea/answer") {
      return ideaAnswer(request, env, cors);
    }

    if (new URL(request.url).pathname === "/shoot-confirmed") {
      return sendShootInvite(request, env, cors);
    }

    if (new URL(request.url).pathname === "/calendar/link/new") {
      return calendarLink(request, env, cors, true);
    }

    if (new URL(request.url).pathname === "/event/join") {
      return joinEvent(request, env, ctx, cors);
    }

    if (new URL(request.url).pathname === "/deliver") {
      return acceptDelivery(request, env, cors);
    }

    if (new URL(request.url).pathname === "/ready") {
      return sendReady(request, env, cors);
    }

    if (new URL(request.url).pathname === "/thumb") {
      return putThumb(request, env, cors);
    }

    if (new URL(request.url).pathname === "/thumb/drop") {
      return dropThumb(request, env, cors);
    }

    if (new URL(request.url).pathname.startsWith("/transfer/")) {
      return handleTransfer(request, env, cors);
    }

    if (new URL(request.url).pathname.startsWith("/call/")) {
      return watchedCall(request, env, ctx, cors);
    }

    if (new URL(request.url).pathname.startsWith("/desk/")) {
      return handleDesk(request, env, cors);
    }

    if (new URL(request.url).pathname === "/paper/sign") return signPaper(request, env, ctx, cors);
    if (new URL(request.url).pathname.startsWith("/papers/")) return handlePaper(request, env, cors);
    if (new URL(request.url).pathname === "/intake") return takeIntake(request, env, ctx, cors);
    if (new URL(request.url).pathname === "/intake/file") return takeIntakeFile(request, env, cors);
    if (new URL(request.url).pathname === "/intake/trouble") return takeIntakeTrouble(request, env, cors);

    if (new URL(request.url).pathname === "/note") {
      return takeNote(request, env, ctx, cors);
    }

    if (new URL(request.url).pathname.startsWith("/ref/")) {
      return handlePartner(request, env, ctx, cors);
    }

    if (new URL(request.url).pathname.startsWith("/code/")) {
      return handleCode(request, env, cors);
    }

    if (new URL(request.url).pathname === "/people/remove") {
      return removePerson(request, env, cors);
    }

    if (new URL(request.url).pathname === "/gear/save") {
      return saveGear(request, env, cors);
    }

    if (new URL(request.url).pathname === "/video/link") return saveVideoLink(request, env, cors);

    let data;
    try {
      data = await request.json();
    } catch {
      return json({ error: "invalid JSON" }, 400, cors);
    }

    // honeypot: humans never fill this field, bots do.
    // pretend success so bots do not learn they were caught.
    if (data.website) {
      return json({ ok: true }, 201, cors);
    }

    // every page names its site; a name that is not one of ours is refused
    // rather than quietly filed on the default wall
    if (data.site && !SITES[data.site]) return json({ error: "unknown site" }, 400, cors);
    const site = data.site || DEFAULT_SITE;
    const { repo, label, perClient } = SITES[site];

    const rawClient = String(data.client || "");
    const client = (SITES[site].clientWord === "proposal") ? rawClient : rawClient.toLowerCase();
    if (perClient && !CLIENT_RE.test(client)) {
      return json({ error: "unknown client" }, 400, cors);
    }
    const labelWord = SITES[site].clientWord || "client";
    const labels = perClient ? [label, labelWord + ":" + client] : [label];
    const idea = String(data.idea || "").trim();
    const name = String(data.name || "").trim().slice(0, 60);
    const hasVoice = !!(data.audio && data.audio.data);

    /* An address the sender typed. It is deliberately never written
       into the issue: these repos are public, and putting a client's
       email in one publishes it to every scraper there is. It reaches
       you through Telegram and your own notification instead, both of
       which are private. */
    const rawEmail = String(data.email || "").trim().slice(0, 120);
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail) ? rawEmail : "";

    // a voice note can stand on its own, so text is only required
    // when nothing was recorded
    if (idea.length > 1000) {
      return json({ error: "idea must be under 1000 characters" }, 400, cors);
    }
    if (idea.length < 10 && !hasVoice) {
      return json({ error: "idea must be at least 10 characters" }, 400, cors);
    }

    const ghHeaders = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "User-Agent": "mc-kresha-idea-box",
      "Content-Type": "application/json"
    };

    // optional picture: the browser already resized it and encoded it
    // as base64 JPEG, so there is nothing heavy to do here.
    let imageUrl = "";
    if (data.image) {
      imageUrl = await uploadImage(data.image, repo, ghHeaders);
    }

    let audioUrl = "";
    if (hasVoice) {
      audioUrl = await uploadAudio(data.audio, repo, ghHeaders, new URL(request.url).origin);
    }

    const oneLine = idea.replace(/\s+/g, " ");
    const word = label === "accepted" ? "Accepted"
      : label === "shoot" ? "Shoot"
      : "Idea";
    const title = oneLine
      ? word + ": " + oneLine.slice(0, 60) + (oneLine.length > 60 ? "..." : "")
      : word + ": voice message";
    const body =
      idea +
      (imageUrl ? "\n\n![idea picture](" + imageUrl + ")" : "") +
      (audioUrl ? "\n\n[voice message](" + audioUrl + ")" : "") +
      "\n\n---\nSubmitted by: " + (name || "anonymous") +
      " (via " + (SITES[site].via || "the idea box") + ")";

    const gh = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({ title, body, labels })
    });

    if (!gh.ok) {
      return json({ error: "could not save idea (github " + gh.status + ")" }, 502, cors);
    }

    // ping Telegram after the reply is sent, so a slow or broken
    // notification never keeps the sender waiting
    const notice = { site, client, name, email, idea, hasImage: !!imageUrl, hasVoice: !!audioUrl };
    ctx.waitUntil(notifyTelegram(env, notice));
    // only the rare, worth keeping ones go to email. Telegram already
    // carries the rest, and a mailbox full of pings is a mailbox
    // nobody reads.
    if (SITES[site].email) ctx.waitUntil(notifyEmail(env, notice));

    // and the person who just accepted gets a confirmation, provided
    // the proposal they accepted actually exists
    if (label === "accepted" && email) {
      ctx.waitUntil((async () => {
        const proposal = await readProposal(env, repo, client);
        await emailClient(env, {
          proposal,
          to: email,
          name,
          chosen: (idea.match(/Chose the (.+?) package\./) || [])[1] || ""
        });
      })());
    }

    return json({ ok: true }, 201, cors);
  }
};

/* Reads the open ideas for one site and returns them ready to render.
   The GitHub call is cached briefly at the edge, so a burst of visitors
   costs one request rather than hundreds. */
async function listIdeas(url, env, cors) {
  const asked = url.searchParams.get("site");
  const site = SITES[asked] ? asked : DEFAULT_SITE;
  const { repo, label, perClient } = SITES[site];

  // on the shared clients repo, a portal must only ever see its own
  // requests, which the client label guarantees
  let labels = label;
  if (perClient) {
    const raw = String(url.searchParams.get("client") || "");
    const client = (SITES[site].clientWord === "proposal") ? raw : raw.toLowerCase();
    if (!CLIENT_RE.test(client)) return json({ error: "unknown client" }, 400, cors);
    labels = label + "," + (SITES[site].clientWord || "client") + ":" + client;
  }

  const api = `https://api.github.com/repos/${repo}/issues` +
    `?labels=${encodeURIComponent(labels)}&state=open&sort=created&direction=desc&per_page=50`;

  const res = await fetch(api, {
    headers: {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "User-Agent": "mc-kresha-idea-box"
    },
    cf: { cacheTtl: 30, cacheEverything: true }
  });

  if (!res.ok) {
    return json({ error: "could not read ideas (github " + res.status + ")" }, 502, cors);
  }

  const issues = await res.json();
  const ideas = issues.filter((i) => !i.pull_request).map((i) => {
    let body = i.body || "";
    let author = i.user ? i.user.login : "anonymous";

    // the wording after "via" differs per site, so match any of them
    const trailer = body.match(/\n*-{3,}\nSubmitted by: (.+?) \(via [^)]*\)\s*$/);
    if (trailer) {
      author = trailer[1];
      body = body.slice(0, trailer.index);
    }

    let image = "";
    const img = body.match(/!\[[^\]]*\]\((https:\/\/[^\s)]+)\)/);
    if (img) {
      image = img[1];
      body = body.replace(img[0], "");
    }

    let audio = "";
    const voice = body.match(/\[voice message\]\((https:\/\/[^\s)]+)\)/);
    if (voice) {
      audio = voice[1];
      body = body.replace(voice[0], "");
    }

    return {
      text: body.trim() || (audio ? "" : i.title.replace(/^Idea:\s*/, "")),
      author,
      image,
      audio
    };
  });

  return json({ ideas }, 200, { ...cors, "Cache-Control": "public, max-age=30" });
}

/* Pictures live on a separate "uploads" branch so that adding one
   does not rebuild the website. They are served straight from
   raw.githubusercontent.com, which is available immediately. */
async function uploadImage(image, repo, ghHeaders) {
  const b64 = String(image.data || "");

  // the browser sends resized JPEG only; anything else is rejected
  if (image.type !== "image/jpeg") return "";
  if (!b64 || b64.length > MAX_IMAGE_B64) return "";
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return "";

  const path = `uploads/${crypto.randomUUID()}.jpg`;

  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method: "PUT",
    headers: ghHeaders,
    body: JSON.stringify({
      message: "Add idea picture",
      content: b64,
      branch: UPLOAD_BRANCH
    })
  });

  if (!res.ok) {
    console.log("image upload failed:", res.status, await res.text());
    return "";
  }

  return `https://raw.githubusercontent.com/${repo}/${UPLOAD_BRANCH}/${path}`;
}

/* Voice notes: same storage as pictures, but played back through
   this worker so the browser gets a real audio content type. */
async function uploadAudio(audio, repo, ghHeaders, origin) {
  const b64 = String(audio.data || "");
  const ext = AUDIO_TYPES[audio.type];

  if (!ext) return "";
  if (!b64 || b64.length > MAX_AUDIO_B64) return "";
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return "";

  const file = `${crypto.randomUUID()}.${ext}`;

  const res = await fetch(`https://api.github.com/repos/${repo}/contents/uploads/${file}`, {
    method: "PUT",
    headers: ghHeaders,
    body: JSON.stringify({
      message: "Add voice message",
      content: b64,
      branch: UPLOAD_BRANCH
    })
  });

  if (!res.ok) {
    console.log("audio upload failed:", res.status, await res.text());
    return "";
  }

  // repo is owner/name; the player needs to know which one to read from
  return `${origin}/audio?repo=${encodeURIComponent(repo)}&f=${encodeURIComponent(file)}`;
}

async function serveAudio(url, env) {
  const file = url.searchParams.get("f") || "";
  const repo = url.searchParams.get("repo") || "";

  if (!/^[0-9a-f-]{36}\.(webm|m4a|mp4|ogg)$/.test(file)) {
    return new Response("bad file", { status: 400 });
  }
  if (!Object.values(SITES).some((s) => s.repo === repo)) {
    return new Response("unknown repo", { status: 400 });
  }

  const raw = await fetch(
    `https://raw.githubusercontent.com/${repo}/${UPLOAD_BRANCH}/uploads/${file}`,
    { headers: { "Authorization": "Bearer " + env.GITHUB_TOKEN }, cf: { cacheTtl: 3600, cacheEverything: true } }
  );

  if (!raw.ok) return new Response("not found", { status: 404 });

  const ext = file.split(".").pop();
  const type = ext === "webm" ? "audio/webm"
    : ext === "ogg" ? "audio/ogg"
    : "audio/mp4";

  return new Response(raw.body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "public, max-age=31536000, immutable",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

/* ============ TELEGRAM ============ */

async function notifyTelegram(env, { site, client, name, email, idea, hasImage, hasVoice }) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  // people trying the example portal are playing, not asking: no ping
  // (the submission itself is still kept as usual)
  if (DEMO_CLIENTS.includes(String(client || "").toLowerCase())) return;

  const meta = SITES[site] || {};
  const who = !meta.perClient || !client ? meta.name
    : meta.clientWord === "proposal" ? meta.name
    : meta.clientWord === "box" ? "idea in the " + client + " box"
    : meta.label === "shoot" ? "shoot date from " + client.toUpperCase()
    : client.toUpperCase() + " request";
  const link = !meta.perClient || !client ? meta.url
    : meta.clientWord === "proposal" ? meta.url + "/p/" + client + "/"
    : meta.clientWord === "box" ? meta.url + "/i/" + client + "/admin.html"
    : meta.url + "/" + client + "/admin.html";
  const extras = [hasImage ? "a picture" : null, hasVoice ? "a voice message" : null].filter(Boolean);

  const lines = [
    "<b>New " + esc(who || site) + "</b>",
    "from " + esc(name || "anonymous"),
    ""
  ];
  lines.push(idea ? esc(idea.slice(0, 700)) : "<i>no text, see the attachment</i>");
  // the address is never written to the public issue, so this and the
  // notification email are the only places it reaches you
  if (email) lines.push("", "Reply to: " + esc(email));
  if (extras.length) lines.push("", "With " + extras.join(" and ") + ".");
  if (link) lines.push("", link);

  await telegram(env, lines.join("\n"));
}

/* One place that actually talks to Telegram, used by the submission
   pings and by the health check. */
/* `buttons` is an optional row of link buttons, [{ text, url }], shown
   under the message. Links only: a button that called back into the
   worker would need a webhook, and a link to the dashboard needs his key
   to do anything, which is the point. */
async function telegram(env, text, buttons) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  try {
    const message = {
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    };
    if (Array.isArray(buttons) && buttons.length) {
      message.reply_markup = { inline_keyboard: [buttons] };
    }
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message)
    });
    if (!res.ok) console.log("telegram failed:", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.log("telegram error:", String(err));
    return false;
  }
}

/* ============ FOLLOW-UPS FROM TELEGRAM ============ */
/* After a call he sends the bot a name and an email. The bot asks the
   language, then which mail, shows the finished mail, and only Send
   actually mails the client. Every step keeps the name and the email as
   the first two lines of the same message, so nothing has to be stored
   between taps: the next tap reads them back from the message itself.

   Only his own chat counts, and only requests carrying the secret that
   setWebhook was given, so nobody else can make the studio mail anyone. */

const FOLLOW_UPS = {
  nl: {
    hello: (first) => "Dag " + first + ",",
    bye: "Met vriendelijke groeten,",
    mails: {
      reels: {
        button: "One Take reels",
        subject: "Ons One Take reel plan",
        lines: ["Bedankt voor het fijne gesprek. Zoals beloofd stuur ik je hierbij ons One Take reel plan: reels gefilmd in één doorlopende take, rechtstreeks naar je feed, zonder zware productie eromheen."],
        link: { text: "Bekijk het plan", url: "https://noiraunoir.com/reels/" }
      },
      // the button only; the mail itself is made per proposal, see proposalMail
      p: { button: "Your proposal" },
      shoot: {
        button: "Book the shoot",
        subject: "Kies je filmdag",
        lines: ["Fijn dat we gaan samenwerken. Kies op de pagina de dag waarop we komen filmen, dan zetten we alles vast."],
        link: { text: "Kies je filmdag", url: "https://noiraunoir.com/reels/#lock" }
      },
      missed: {
        button: "Missed call",
        subject: "Een nieuw moment",
        lines: ["We hebben elkaar helaas gemist. Kies hier een nieuw moment dat je past, dan bellen we je dan."],
        link: { text: "Kies een nieuw moment", url: "https://noiraunoir.com/call/" }
      }
    },
    proposal: (brand) => ({
      subject: "Ons voorstel voor " + brand,
      lines: ["Bedankt voor het fijne gesprek. Zoals beloofd vind je hier ons voorstel voor " + brand + "."],
      linkText: "Bekijk het voorstel"
    })
  },
  en: {
    hello: (first) => "Hi " + first + ",",
    bye: "Kind regards,",
    mails: {
      reels: {
        button: "One Take reels",
        subject: "Our One Take reel plan",
        lines: ["Thank you for the good conversation. As promised, here is our One Take reel plan: reels filmed in one continuous take, straight to your feed, without heavy production around it."],
        link: { text: "See the plan", url: "https://noiraunoir.com/reels/" }
      },
      p: { button: "Your proposal" },
      shoot: {
        button: "Book the shoot",
        subject: "Pick your filming day",
        lines: ["Great that we will be working together. Pick the day we come and film on the page, and we will lock everything in."],
        link: { text: "Pick your filming day", url: "https://noiraunoir.com/reels/#lock" }
      },
      missed: {
        button: "Missed call",
        subject: "A new moment",
        lines: ["Unfortunately we missed each other. Pick a new moment that suits you here and we will call you then."],
        link: { text: "Pick a new moment", url: "https://noiraunoir.com/call/" }
      }
    },
    proposal: (brand) => ({
      subject: "Our proposal for " + brand,
      lines: ["Thank you for the good conversation. As promised, here is our proposal for " + brand + "."],
      linkText: "See the proposal"
    })
  }
};
const FOLLOW_UP_SIGNER = "Daniele";
const LANG_NAME = { nl: "Nederlands", en: "English" };

/* Derived from the bot token, so there is no extra secret to keep: the
   same token always gives the same value, and nobody without it can. */
async function hookSecret(env) {
  const bytes = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode("follow-up hook " + env.TELEGRAM_BOT_TOKEN));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

/* Open once after a deploy (or after the bot token changes) and Telegram
   starts sending what he types to /telegram. Harmless to open again. */
async function telegramHookSetup(request, env, cors) {
  if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "no TELEGRAM_BOT_TOKEN on this worker" }, 503, cors);
  const hook = new URL(request.url);
  hook.pathname = "/telegram";
  hook.search = "";
  const done = await tg(env, "setWebhook", {
    url: hook.toString(),
    secret_token: await hookSecret(env),
    allowed_updates: ["message", "callback_query"]
  });
  return done
    ? json({ done: "The bot now listens. Send it a name and an email." }, 200, cors)
    : json({ error: "Telegram refused setWebhook, see the worker log." }, 502, cors);
}

/* Any Telegram method, returning its result or null. */
async function tg(env, method, body) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      console.log("telegram " + method + " failed:", res.status, await res.text());
      return null;
    }
    return (await res.json()).result;
  } catch (err) {
    console.log("telegram " + method + " error:", String(err));
    return null;
  }
}

async function telegramUpdate(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return new Response("off");
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await hookSecret(env)) {
    return new Response("no", { status: 403 });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("ok");
  }
  // always 200 once it is really Telegram, or it keeps retrying the same
  // update and a failure would turn into a loop of messages
  try {
    if (update.message) await followUpStart(env, update.message);
    else if (update.callback_query) await followUpTap(env, update.callback_query);
  } catch (err) {
    console.log("follow-up failed:", String(err));
  }
  return new Response("ok");
}

const isMine = (env, chat) => chat && String(chat.id) === String(env.TELEGRAM_CHAT_ID).trim();

const EMAIL_RE = /[^\s<>(),;:"']+@[^\s<>(),;:"']+\.[a-z]{2,}/i;

/* "Tuur tuur@stook.be", in any order, with or without commas. */
function parseWho(text) {
  const email = (String(text || "").match(EMAIL_RE) || [])[0];
  if (!email) return null;
  const name = String(text).replace(email, " ").replace(/[,;:<>()"]/g, " ").replace(/\s+/g, " ").trim();
  if (!name) return null;
  const first = name.split(" ")[0];
  return { name, first: first.charAt(0).toUpperCase() + first.slice(1), email };
}

/* The first two lines of every bot message in this flow. */
const whoHead = (who) => "<b>Follow-up for " + esc(who.name) + "</b>\n" + esc(who.email);

/* Read back from the message the tap came from. */
function whoFromMessage(message) {
  const lines = String((message && message.text) || "").split("\n");
  const name = (lines[0] || "").replace(/^(Follow-up for|Sent to) /, "");
  return parseWho(name + " " + (lines[1] || ""));
}

const langButtons = () => ({
  inline_keyboard: [[
    { text: "Nederlands", callback_data: "fl:nl" },
    { text: "English", callback_data: "fl:en" }
  ]]
});

/* The reels mails ask which page first: the niche and the currency,
   since a tattoo artist in the States should land on the tattoo page in
   dollars. One tap picks both. */
const PAGE_KINDS = ["reels", "shoot"];
const REEL_PAGES = [
  ["restaurant", "Restaurants"],
  ["tattoo", "Tattoo artists"],
  ["interview", "Interviews"]
];
const pageButtons = (lang, kind) => ({
  inline_keyboard: [
    ...REEL_PAGES.map(([niche, label]) => [
      { text: label + " €", callback_data: "fu:" + lang + ":" + kind + ":" + niche },
      { text: label + " $", callback_data: "fu:" + lang + ":" + kind + ":" + niche + "-usd" }
    ]),
    [{ text: "Back", callback_data: "fl:" + lang }]
  ]
});
function pageOf(slug) {
  const m = /^(restaurant|tattoo|interview)(-usd)?$/.exec(String(slug || ""));
  if (!m) return null;
  const label = REEL_PAGES.find(([n]) => n === m[1])[1];
  return { niche: m[1], usd: !!m[2], label: label + (m[2] ? ", dollars" : ", euros") };
}

const mailButtons = (lang) => ({
  inline_keyboard: [
    ...Object.entries(FOLLOW_UPS[lang].mails).map(([kind, m]) => [{ text: m.button, callback_data: "fu:" + lang + ":" + kind }]),
    [{ text: "Back", callback_data: "fb" }]
  ]
});

async function followUpStart(env, message) {
  if (!isMine(env, message.chat)) return;
  const who = parseWho(message.text);
  if (!who) {
    await tg(env, "sendMessage", {
      chat_id: message.chat.id,
      text: "Send me a name and an email after a call, like:\nTuur tuur@stook.be"
    });
    return;
  }
  await tg(env, "sendMessage", {
    chat_id: message.chat.id,
    parse_mode: "HTML",
    text: whoHead(who) + "\n\nWhich language do they speak?",
    reply_markup: langButtons()
  });
}

async function followUpTap(env, q) {
  const message = q.message;
  const answer = (text) => tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: text || "" });
  if (!message || !isMine(env, message.chat)) return answer();

  const who = whoFromMessage(message);
  if (!who) return answer("I lost the name and email, send them again.");

  const edit = (text, markup) => tg(env, "editMessageText", {
    chat_id: message.chat.id,
    message_id: message.message_id,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    text: whoHead(who) + "\n\n" + text,
    reply_markup: markup || { inline_keyboard: [] }
  });

  const [step, lang, kind, slug] = String(q.data || "").split(":");
  const mail = await followUpMail(env, lang, kind, slug);
  // what the Send button carries, the proposal included
  const pick = lang + ":" + kind + (slug ? ":" + slug : "");

  if (step === "fb") {
    await edit("Which language do they speak?", langButtons());
    return answer();
  }
  if (step === "fl" && FOLLOW_UPS[lang]) {
    await edit(LANG_NAME[lang] + ". Which mail?", mailButtons(lang));
    return answer();
  }
  // the proposal mail needs to know which proposal first
  if (step === "fu" && kind === "p" && !slug && FOLLOW_UPS[lang]) {
    const list = await openProposals(env);
    if (!list.length) return answer("No open proposals in the dashboard. Make one first.");
    await edit(LANG_NAME[lang] + ". Which proposal?", {
      inline_keyboard: [
        ...list.map((x) => [{ text: x.brand, callback_data: "fu:" + lang + ":p:" + x.slug }]),
        [{ text: "Back", callback_data: "fl:" + lang }]
      ]
    });
    return answer();
  }
  // the reels mails need to know which page and which currency first
  if (step === "fu" && PAGE_KINDS.includes(kind) && !slug && FOLLOW_UPS[lang]) {
    await edit(LANG_NAME[lang] + ". Which page should it link to?", pageButtons(lang, kind));
    return answer();
  }
  if (step === "fu" && mail) {
    await edit("<b>" + esc(mail.subject) + "</b>\n\n" + esc(followUpText(lang, mail, who)), {
      inline_keyboard: [[
        { text: "Send", callback_data: "fs:" + pick },
        { text: "Back", callback_data: slug ? "fu:" + lang + ":" + kind : "fl:" + lang }
      ]]
    });
    return answer();
  }
  if (step === "fs" && mail) {
    // a double tap must not mail the client twice
    const mark = "followup/sent/" + message.chat.id + "-" + message.message_id;
    if (env.DELIVERIES) {
      if (await env.DELIVERIES.head(mark)) return answer("Already sent.");
      await env.DELIVERIES.put(mark, new Date().toISOString());
    }
    const problem = await sendFollowUp(env, lang, mail, who);
    if (problem) {
      if (env.DELIVERIES) await env.DELIVERIES.delete(mark);
      await answer("Not sent: " + problem);
      return;
    }
    await tg(env, "editMessageText", {
      chat_id: message.chat.id,
      message_id: message.message_id,
      parse_mode: "HTML",
      text: "<b>Sent to " + esc(who.name) + "</b>\n" + esc(who.email) + "\n\n" +
        esc(mail.button + (mail.page ? " (" + mail.page + ")" : "") + ", " + LANG_NAME[lang] + ". A copy is in your inbox.")
    });
    return answer("Sent.");
  }
  return answer();
}

/* The fixed mails, or the one made for a proposal from its own file. */
async function followUpMail(env, lang, kind, slug) {
  const words = FOLLOW_UPS[lang];
  if (!words || !kind || !words.mails[kind]) return null;
  if (PAGE_KINDS.includes(kind)) {
    const page = pageOf(slug);
    if (!page) return null;
    const base = words.mails[kind];
    const url = "https://noiraunoir.com/reels/" + page.niche + "/" + (page.usd ? "?usd" : "") +
      (kind === "shoot" ? "#lock" : "");
    return { ...base, page: page.label, link: { text: base.link.text, url } };
  }
  if (kind !== "p") return words.mails[kind];
  if (!slug || !/^[A-Za-z0-9_-]{6,40}$/.test(slug)) return null;
  const proposal = await readProposal(env, BRIEF_REPO, slug);
  if (!proposal) return null;
  const made = words.proposal(String(proposal.client || "").trim() || "jullie");
  return {
    button: words.mails.p.button,
    subject: made.subject,
    lines: made.lines,
    link: { text: made.linkText, url: "https://noiraunoir.com/p/" + slug + "/" }
  };
}

/* The proposals in the dashboard, leaving out any already accepted. */
async function openProposals(env) {
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "mc-kresha-idea-box"
  };
  try {
    const [files, accepted] = await Promise.all([
      fetch(`https://api.github.com/repos/${BRIEF_REPO}/contents/proposals`, { headers }),
      fetch(`https://api.github.com/repos/${BRIEF_REPO}/issues?labels=accepted&state=open&per_page=100`, { headers })
    ]);
    if (!files.ok) return [];
    const taken = new Set(accepted.ok
      ? (await accepted.json()).flatMap((i) => (i.labels || []).map((l) => String(l.name || l)))
      : []);
    const slugs = (await files.json())
      .filter((f) => f.type === "file" && f.name.endsWith(".json") && !f.name.startsWith("_"))
      .map((f) => f.name.slice(0, -".json".length))
      .filter((slug) => !taken.has("proposal:" + slug))
      .slice(0, 12);
    return await Promise.all(slugs.map(async (slug) => {
      const d = await readProposal(env, BRIEF_REPO, slug);
      return { slug, brand: String((d && d.client) || slug).slice(0, 40) };
    }));
  } catch (err) {
    console.log("follow-up could not list proposals:", String(err));
    return [];
  }
}

function followUpText(lang, mail, who) {
  const words = FOLLOW_UPS[lang];
  return [
    words.hello(who.first),
    "",
    ...mail.lines.flatMap((l) => [l, ""]),
    ...(mail.link ? [mail.link.url, ""] : []),
    ...(mail.closing ? [mail.closing, ""] : []),
    words.bye,
    FOLLOW_UP_SIGNER,
    "Noir au Noir"
  ].join("\n");
}

/* Returns null when sent, otherwise what went wrong, for the tap. */
async function sendFollowUp(env, lang, mail, who) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return "mail is not set up on the worker";
  const words = FOLLOW_UPS[lang];
  const html = glassShell([
    glassKicker(),
    glassHeading(words.hello(who.first)),
    ...mail.lines.map((l) => glassText(esc(l))),
    ...(mail.link ? [glassButton(mail.link.text, mail.link.url), glassUrl(mail.link.url)] : []),
    ...(mail.closing ? [glassText(esc(mail.closing), 30)] : []),
    glassText(esc(words.bye) + "<br>" + esc(FOLLOW_UP_SIGNER), mail.closing ? 24 : 30),
    glassSignature()
  ]);
  const text = followUpText(lang, mail, who) + "\n" + REPLY_TO;
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [who.email],
        // his copy, since this mail never passes through his own outbox
        ...(env.MAIL_TO ? { bcc: [env.MAIL_TO] } : {}),
        reply_to: REPLY_TO,
        subject: mail.subject,
        html,
        text
      })
    });
    if (!res.ok) {
      console.log("follow-up mail failed:", res.status, await res.text());
      return "the mail service said " + res.status;
    }
    return null;
  } catch (err) {
    console.log("follow-up mail error:", String(err));
    return "the mail service could not be reached";
  }
}

/* ============ EMAIL ============ */
/* Telegram is right for "something happened". Email is right for the
   two things worth keeping and forwarding: somebody accepting a
   proposal, and somebody booking a shoot day.

   It stays completely switched off until RESEND_API_KEY exists, so
   this ships harmlessly and turns itself on the moment the secret is
   added. Nothing here is hardcoded: MAIL_TO is where it lands and
   MAIL_FROM is who it comes from, so moving off the shared Resend
   sender onto send.noiraunoir.com is a setting, not a code change.

   Every mail is built from the glass pieces further down (glassShell
   and the blocks after it), the house style as far as mail allows:
   Satoshi where the app loads web fonts, the system font where it does
   not. Tables and inline styles, because email clients are stuck in
   2005. */

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_FROM = "Noir au Noir <onboarding@resend.dev>";
const REPLY_TO = "info@noiraunoir.com";
// the line under the name in a client facing mail. One place, because
// getting this wrong is getting it wrong in front of a client: the
// company is a US production company, not a Belgian photographer.
const STUDIO_LINE = "Production company &middot; Las Vegas, Nevada";

async function notifyEmail(env, { site, client, name, email, idea }) {
  // say so out loud. Returning quietly here once cost an evening,
  // because a missing key and a delivered mail look identical in the
  // logs when neither writes a line.
  if (!env.RESEND_API_KEY || !env.MAIL_TO) {
    console.log("email skipped: RESEND_API_KEY " + (env.RESEND_API_KEY ? "set" : "MISSING") +
      ", MAIL_TO " + (env.MAIL_TO ? "set" : "MISSING"));
    return false;
  }
  console.log("emailing " + site + " for " + client);

  const meta = SITES[site] || {};
  const isProposal = meta.label === "accepted";
  // a proposal is addressed by an unguessable slug, so the subject has
  // to go and look up whose proposal it actually is
  const who = isProposal
    ? await (async () => { const p = await readProposal(env, meta.repo, client); return p && String(p.client || "").trim(); })() || client
    : (client || "").toUpperCase();

  const chosen = isProposal ? (idea.match(/Chose the (.+?) package\./) || [])[1] : "";
  const booked = !isProposal ? (idea.match(/Picked (\d{4}-\d{2}-\d{2})(?: at (\d{1,2}:\d{2}))?/) || []) : [];
  const extra = isProposal ? (idea.match(/Note:\s*([\s\S]+)$/) || [])[1] : "";

  const subject = isProposal
    ? (chosen ? who + " chose " + chosen : who + " accepted the proposal")
    : (booked[1] ? who + " picked " + prettyDate(booked[1]) : who + " picked a shoot date");

  const link = isProposal
    ? meta.url + "/p/" + client + "/"
    : meta.url + "/" + client + "/admin.html";

  const detail = isProposal
    ? { label: "The package", big: chosen || "Accepted", sub: "" }
    : { label: "The day", big: booked[1] ? prettyDate(booked[1]) : "A date was picked", sub: booked[2] ? "at " + booked[2] : "" };

  const html = mailHtml({
    headline: subject,
    lead: (name ? esc(name) : "Someone") + " just did this from " +
      (isProposal ? "the proposal you sent." : "their portal.") +
      (email ? "<br>Reply to: <a href=\"mailto:" + esc(email) + "\" style=\"color:#ffffff;\">" + esc(email) + "</a>" : ""),
    detail,
    quote: extra ? extra.trim() : "",
    action: { text: isProposal ? "Open the proposal" : "Confirm the date", url: link },
    foot: isProposal
      ? "Sent when a proposal is accepted."
      : "Sent when a client picks a shoot date. Confirm it and it becomes their next shoot."
  });

  const text = [
    subject,
    "",
    detail.label + ": " + detail.big + (detail.sub ? " " + detail.sub : ""),
    extra ? "\nThey added: " + extra.trim() : "",
    "",
    link
  ].filter((l) => l !== null).join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        // trimmed, because a key pasted with a trailing newline is
        // indistinguishable from a wrong one at the far end
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM || DEFAULT_FROM,
        to: [env.MAIL_TO],
        reply_to: REPLY_TO,
        subject,
        html,
        text
      })
    });
    if (!res.ok) console.log("resend failed:", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.log("resend error:", String(err));
    return false;
  }
}

/* ============ DELIVERING THE WORK ============ */
/* The month's finished work, kept where a client can always fetch it
   again. This replaces a WeTransfer link that expires in seven days
   with a page that still works next March.

   Files live in R2, one folder per client per month. Nothing in the
   bucket has a public address: every byte a client downloads is handed
   over by this worker, which is also why downloads can be counted,
   revoked, or restricted later without moving anything.

   Uploading is guarded by the admin key, the same as the mail routes.
   Downloading is not, deliberately: it sits at the same level as the
   portal it belongs to, which is reachable by anyone who knows the
   client name. Raising that is a per client code and a separate job. */

const MONTH_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
// Workers cap a request body at 100MB, so refuse just under it and say
// so, rather than failing halfway through a long upload
const MAX_UPLOAD = 95 * 1024 * 1024;

/* A film bigger than one request can carry goes up in parts, each under
   the cap, and the bucket joins them into one file at the end. The page
   cuts the file; this only passes each part on. Steps, all on the same
   address as a normal upload, so the same key check runs first:
     start  (size=)          opens it, answers { upload }
     part   (upload=, part=) one piece, answers { part, etag }
     done   (upload=)        body { parts: [{ part, etag }] }, joins them
     abort  (upload=)        throws the pieces away
   The ceiling on the whole file is there for the free storage, which a
   few films of many gigabytes would fill on their own. */
const MAX_WHOLE_FILE = 4 * 1024 * 1024 * 1024;

async function inParts(step, request, url, env, cors, key, type) {
  try {
    if (step === "start") {
      const total = Number(url.searchParams.get("size"));
      if (!(total > 0)) return json({ error: "the upload did not say how big the file is" }, 411, cors);
      if (total > MAX_WHOLE_FILE) return json({ error: "that file is over 4GB. Export it smaller." }, 413, cors);
      const up = await env.DELIVERIES.createMultipartUpload(key, { httpMetadata: { contentType: type } });
      return json({ upload: up.uploadId }, 201, cors);
    }

    const id = String(url.searchParams.get("upload") || "");
    if (!id || id.length > 1024) return json({ error: "no upload to add to" }, 400, cors);
    const up = env.DELIVERIES.resumeMultipartUpload(key, id);

    if (step === "part") {
      const n = Number(url.searchParams.get("part"));
      if (!Number.isInteger(n) || n < 1 || n > 10000) return json({ error: "bad part number" }, 400, cors);
      const size = statedSize(request);
      if (size < 0) return json({ error: NO_SIZE }, 411, cors);
      if (size > MAX_UPLOAD) return json({ error: "that part is too big" }, 413, cors);
      const part = await up.uploadPart(n, request.body);
      return json({ part: part.partNumber, etag: part.etag }, 201, cors);
    }

    if (step === "done") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
      const parts = (Array.isArray(body.parts) ? body.parts : [])
        .map((p) => ({ partNumber: Number(p.part), etag: String(p.etag || "") }))
        .filter((p) => Number.isInteger(p.partNumber) && p.etag);
      if (!parts.length) return json({ error: "no parts to join" }, 400, cors);
      await up.complete(parts);
      return json({ ok: true }, 201, cors);
    }

    if (step === "abort") {
      await up.abort();
      return json({ ok: true }, 200, cors);
    }

    return json({ error: "unknown step" }, 400, cors);
  } catch (err) {
    console.log("upload in parts failed at " + step + ":", String(err));
    return json({ error: "could not store it (" + step + ")" }, 502, cors);
  }
}

function deliveryKey(client, month, name) {
  return client + "/" + month + "/" + name;
}

/* A file name that cannot escape its folder or carry surprises.
   Anything with a path in it is refused rather than quietly trimmed to
   its last part: silently storing a file under a different name than
   the one asked for is worse than saying no. */
/* What the caller says it is sending. A request that leaves the length
   out is refused rather than trusted: a cap that can be skipped by
   omitting a header is not a cap, and a browser sending a file always
   states its length. */
function statedSize(request) {
  const raw = request.headers.get("Content-Length");
  if (raw === null) return -1;
  const size = Number(raw);
  return Number.isFinite(size) && size >= 0 ? size : -1;
}

const NO_SIZE = "the upload did not say how big it is, so it was not accepted";

function safeName(raw) {
  const name = String(raw || "").trim();
  if (!name || name.length > 120) return "";
  if (/[\\/]/.test(name)) return "";
  if (name === "." || name === "..") return "";
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)) return "";
  return name;
}

async function acceptDelivery(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const url = new URL(request.url);
  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const month = String(url.searchParams.get("month") || "");
  const name = safeName(url.searchParams.get("name"));
  const key = request.headers.get("X-Studio-Key") || "";

  if (!key) return json({ error: "no key" }, 401, cors);
  if (!CLIENT_RE.test(client)) return json({ error: "unknown client" }, 400, cors);
  if (!MONTH_RE.test(month)) return json({ error: "bad month" }, 400, cors);
  if (!name) return json({ error: "that file name cannot be used" }, 400, cors);
  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  // a file too big for one request arrives in parts, see inParts
  const step = url.searchParams.get("step");
  if (step) {
    return inParts(step, request, url, env, cors, deliveryKey(client, month, name),
      request.headers.get("X-File-Type") || "application/octet-stream");
  }

  const size = statedSize(request);
  if (size < 0) return json({ error: NO_SIZE }, 411, cors);
  if (size > MAX_UPLOAD) {
    return json({
      error: "that file is over 95MB, which is more than one upload can carry. " +
        "Reload the page so it sends it in parts."
    }, 413, cors);
  }

  try {
    await env.DELIVERIES.put(deliveryKey(client, month, name), request.body, {
      httpMetadata: { contentType: request.headers.get("X-File-Type") || "application/octet-stream" }
    });
    return json({ ok: true, name }, 201, cors);
  } catch (err) {
    console.log("delivery upload failed:", String(err));
    return json({ error: "could not store it" }, 502, cors);
  }
}

/* ============ ONE FRAME PER POST ============ */
/* A still from a piece, shown on the posting calendar so a month reads
   as pictures rather than as dots. Small on purpose: it is a thumbnail
   next to a caption, not a deliverable, and the finished films already
   have their own place to live.

   Kept apart from deliveries under _thumb/, because a client folder
   cannot begin with an underscore. Served without a key, since the
   portal that shows it has no key either. */

const THUMB_MAX = 900 * 1024;
const POST_RE = /^[A-Za-z0-9_-]{4,24}$/;

const thumbKey = (client, post) => "_thumb/" + client + "/" + post + ".jpg";

async function serveThumb(url, env, request, ctx) {
  if (!env.DELIVERIES) return new Response("storage is not connected", { status: 503 });

  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const post = String(url.searchParams.get("post") || "");
  if (!CLIENT_RE.test(client) || !POST_RE.test(post)) {
    return new Response("unknown frame", { status: 400 });
  }

  const held = await edgeHit(request);
  if (held) return held;

  const object = await env.DELIVERIES.get(thumbKey(client, post));
  if (!object) return new Response("not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  // shown in the page rather than downloaded, unlike a delivery
  headers.set("Cache-Control", "public, max-age=" + EDGE_THUMB);
  headers.set("Access-Control-Allow-Origin", "*");

  const res = new Response(object.body, { headers });
  edgeKeep(request, res.clone(), ctx);
  return res;
}

async function putThumb(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const url = new URL(request.url);
  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const post = String(url.searchParams.get("post") || "");
  const key = request.headers.get("X-Studio-Key") || "";

  if (!key) return json({ error: "no key" }, 401, cors);
  if (!CLIENT_RE.test(client)) return json({ error: "unknown client" }, 400, cors);
  if (!POST_RE.test(post)) return json({ error: "unknown post" }, 400, cors);
  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  const type = request.headers.get("X-File-Type") || "";
  if (!/^image\//.test(type)) return json({ error: "that is not a picture" }, 400, cors);

  const size = statedSize(request);
  if (size < 0) return json({ error: NO_SIZE }, 411, cors);
  if (size > THUMB_MAX) {
    return json({ error: "that frame is too big. It only needs to be a thumbnail." }, 413, cors);
  }

  try {
    await env.DELIVERIES.put(thumbKey(client, post), request.body, {
      httpMetadata: { contentType: type }
    });
    return json({ ok: true, post }, 201, cors);
  } catch (err) {
    console.log("thumb upload failed:", String(err));
    return json({ error: "could not store it" }, 502, cors);
  }
}

async function dropThumb(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const url = new URL(request.url);
  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const post = String(url.searchParams.get("post") || "");
  const key = request.headers.get("X-Studio-Key") || "";

  if (!key) return json({ error: "no key" }, 401, cors);
  if (!CLIENT_RE.test(client) || !POST_RE.test(post)) return json({ error: "unknown frame" }, 400, cors);
  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  await env.DELIVERIES.delete(thumbKey(client, post));
  return json({ ok: true }, 200, cors);
}

async function listDelivery(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const month = String(url.searchParams.get("month") || "");
  if (!CLIENT_RE.test(client) || !MONTH_RE.test(month)) {
    return json({ error: "unknown delivery" }, 400, cors);
  }

  try {
    const listed = await env.DELIVERIES.list({ prefix: client + "/" + month + "/", limit: 500 });
    const files = listed.objects.map((o) => ({
      name: o.key.split("/").pop(),
      size: o.size,
      type: (o.httpMetadata && o.httpMetadata.contentType) || "",
      uploaded: o.uploaded
    })).sort((a, b) => a.name.localeCompare(b.name));

    // when they were last told it was ready, so the editor can say so
    const told = await readRecord(env, toldKey(client, month));

    return json({ files, told: told ? { at: told.at, count: told.count } : null }, 200,
      { ...cors, "Cache-Control": "public, max-age=30" });
  } catch (err) {
    console.log("could not list a delivery:", String(err));
    return json({ error: "could not read it" }, 502, cors);
  }
}

/* ============ YOUR REELS ARE READY ============ */
/* A client's delivery sits on their page the moment it is uploaded, but
   nothing told them. This does, once he presses the button in their
   editor: how many, and the link. Like the welcome it mails an address
   the caller supplies (it lives in the private repo, which only the
   dashboard can read), so it is behind the key and the portal must
   exist. When it went out is remembered per month, without the address. */
const toldKey = (client, month) => "_told/" + client + "/" + month + ".json";
// when a client last opened their own page (the portal reports it)
const openedKey = (client) => "_opened/" + client + ".json";
const READY_FILM = /\.(mp4|mov|m4v|webm)$/i;
const READY_PICTURE = /\.(jpe?g|png|webp|heic|heif|tiff?)$/i;

async function sendReady(request, env, cors) {
  let data;
  try { data = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }

  const key = String(data.key || "");
  const client = String(data.client || "").toLowerCase();
  const month = String(data.month || "");
  const to = String(data.email || "").trim().slice(0, 120);
  const who = String(data.name || "").trim().slice(0, 60);

  if (!key) return json({ error: "no key" }, 401, cors);
  if (!CLIENT_RE.test(client) || !MONTH_RE.test(month)) return json({ error: "unknown delivery" }, 400, cors);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return json({ error: "bad email" }, 400, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);

  const plan = await readJson(env, CLIENTS_REPO, `data/${client}.json`);
  if (!plan) return json({ error: "no portal by that name" }, 404, cors);
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return json({ error: "mail is not configured on this worker" }, 503, cors);
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const listed = await env.DELIVERIES.list({ prefix: client + "/" + month + "/", limit: 500 });
  const names = listed.objects.map((o) => o.key.split("/").pop());
  const films = names.filter((n) => READY_FILM.test(n)).length;
  const pictures = names.filter((n) => READY_PICTURE.test(n)).length;
  if (!names.length) return json({ error: "nothing is delivered in that month yet" }, 400, cors);

  const ok = await mailReady(env, { to, who, client, plan, month, films, pictures, files: names.length });
  if (!ok) return json({ error: "the mail service refused it" }, 502, cors);

  const at = new Date().toISOString();
  const count = films || names.length;
  await env.DELIVERIES.put(toldKey(client, month), JSON.stringify({ at, count }), {
    httpMetadata: { contentType: "application/json" }
  });
  return json({ ok: true, at, count }, 200, cors);
}

function readyMonthName(plan, month) {
  const entry = (plan.deliveries || []).find((d) => d.month === month);
  if (entry && entry.label) return entry.label;
  const [y, m] = month.split("-");
  const d = new Date(Date.UTC(Number(y), Number(m) - 1, 1));
  return isNaN(d.getTime()) ? month : d.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
}

async function mailReady(env, { to, who, client, plan, month, films, pictures, files }) {
  const reels = plan.kind === "reels";
  const brand = String(plan.name || client).trim();
  const first = who.split(/\s+/)[0];
  const when = readyMonthName(plan, month);
  // a One take page is only the reels; anyone else finds them under Files
  const url = "https://noiraunoir.com/" + client + "/" + (reels ? "" : "#files");

  const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
  const what = reels
    ? plural(films || files, "reel", "reels")
    : [films ? plural(films, "film", "films") : "", pictures ? plural(pictures, "photo", "photos") : ""]
        .filter(Boolean).join(" and ") || plural(files, "file", "files");

  const subject = reels
    ? (films === 1 ? "Your reel is ready" : "Your " + (films || files) + " reels are ready")
    : "Your " + when + " delivery is ready";

  const line = reels
    ? "Your " + what + " from " + when + " " + ((films || files) === 1 ? "is" : "are") +
      " ready. Watch them on your page, tap one for sound, and download the ones you want. They stay there."
    : "Everything from " + when + " is ready on your page: " + what + ", ready to download. It stays there.";

  const html = glassMail({
    greeting: first ? "Hi " + first + "." : "Hello.",
    line,
    pane: { label: reels ? "Ready to post" : "Ready to download", big: what, sub: brand + " \u00b7 " + when },
    button: { text: reels ? "Watch and download" : "Open your delivery", url },
    closing: "Anything you want changed, just reply to this mail."
  });

  const text = [
    subject, "",
    first ? "Hi " + first + "." : "Hello.",
    line, "",
    url, "",
    "Anything you want changed, just reply to this mail.", "",
    "Noir au Noir", REPLY_TO
  ].join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], reply_to: REPLY_TO, subject, html, text })
    });
    if (!res.ok) console.log("ready mail failed:", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.log("ready mail error:", String(err));
    return false;
  }
}

/* ============ GLASS MAIL ============ */
/* The house style, as far as mail allows. No mail app blurs, Gmail
   drops web fonts and background gradients, and several strip anything
   they do not understand, so the glass is built from what survives
   everywhere: a raised dark pane, a faint edge with a lighter line along
   its top, white type dimmed in the same steps as the site. Where the
   app can do more (Apple Mail, iPhone) it gets Satoshi and the two soft
   glows behind the page; everywhere else it gets the same layout on
   plain black in the system font.

   Colours are hex rather than rgba: they are the site's white at 70, 60
   and 45 percent over black, worked out, because not every app
   composites rgba. */
const GLASS = {
  ink: "#F2F2F2",
  dim: "#A9A9A9",     // 70%
  quiet: "#919191",   // 60%
  faint: "#6D6D6D",   // 45%
  pane: "#0D0D0D",    // 5% white over black
  edge: "#1F1F1F",    // the pane's border
  lip: "#383838",     // its lighter top line
  rule: "#1A1A1A",
  font: "'Satoshi', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif"
};

/* The pieces every mail is built from. Each returns table rows for the
   600px column, so a template is a list of these and nothing else. */
const gf = () => "font-family:" + GLASS.font + ";";

function glassShell(rows) {
  const fonts = [400, 500, 700].map((w) =>
    `@font-face{font-family:'Satoshi';font-weight:${w};font-style:normal;` +
    `src:url('https://noiraunoir.com/assets/fonts/satoshi-${w}.woff2') format('woff2');}`).join("");
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">
<style>${fonts}
body{margin:0;padding:0;background:#000000;}
a{color:${GLASS.ink};}
@media (max-width:620px){.pad{padding-left:22px !important;padding-right:22px !important;}.big{font-size:26px !important;}}
</style></head>
<body style="margin:0;padding:0;background-color:#000000;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#000000"
  style="width:100%;border-collapse:collapse;background-color:#000000;background-image:radial-gradient(620px 420px at 92% -8%, rgba(255,255,255,0.10), rgba(255,255,255,0) 62%),radial-gradient(520px 380px at -8% 108%, rgba(255,255,255,0.07), rgba(255,255,255,0) 62%);">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;max-width:100%;border-collapse:collapse;">
${rows.join("\n")}
</table>
</td></tr></table>
</body></html>`;
}

const glassKicker = () =>
  `<tr><td class="pad" style="padding:30px 36px 0 36px;${gf()}font-size:11px;font-weight:700;letter-spacing:4px;text-transform:uppercase;color:${GLASS.quiet};">Noir au Noir</td></tr>`;

const glassHeading = (text) =>
  `<tr><td class="pad" style="padding:26px 36px 0 36px;${gf()}font-size:34px;line-height:1.1;font-weight:500;letter-spacing:-0.6px;color:${GLASS.ink};">${esc(text)}</td></tr>`;

/* `html` is inserted as it is: callers pass either escaped text or markup
   they built themselves, never anything a stranger typed. */
const glassText = (html, top = 16, color = GLASS.dim) =>
  `<tr><td class="pad" style="padding:${top}px 36px 0 36px;${gf()}font-size:15px;line-height:1.7;color:${color};">${html}</td></tr>`;

const glassLabel = (text, top = 32) =>
  `<tr><td class="pad" style="padding:${top}px 36px 0 36px;${gf()}font-size:10px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:${GLASS.faint};">${esc(text)}</td></tr>`;

/* The raised pane: a faint edge and a lighter line along its top, which is
   what reads as glass once blur is off the table. `inner` is rows. */
const glassPane = (inner, top = 30) =>
  `<tr><td class="pad" style="padding:${top}px 36px 0 36px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${GLASS.pane}"
      style="width:100%;border-collapse:separate;background-color:${GLASS.pane};border:1px solid ${GLASS.edge};border-top:1px solid ${GLASS.lip};border-radius:20px;">
      ${inner}
    </table>
  </td></tr>`;

const paneLabel = (text) =>
  `<tr><td style="padding:24px 26px 6px 26px;${gf()}font-size:10px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:${GLASS.faint};">${esc(text)}</td></tr>`;

const paneBig = (text, top = 0, bottom = 6) =>
  `<tr><td class="big" style="padding:${top}px 26px ${bottom}px 26px;${gf()}font-size:30px;line-height:1.15;font-weight:500;letter-spacing:-0.5px;color:${GLASS.ink};">${esc(text)}</td></tr>`;

const paneSmall = (html, bottom = 24, color = GLASS.quiet) =>
  `<tr><td style="padding:0 26px ${bottom}px 26px;${gf()}font-size:14px;line-height:1.7;color:${color};">${html}</td></tr>`;

const glassButton = (text, url, top = 28) =>
  `<tr><td class="pad" style="padding:${top}px 36px 0 36px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;">
      <tr><td bgcolor="${GLASS.ink}" style="background-color:${GLASS.ink};border-radius:999px;">
        <a href="${esc(url)}" style="display:inline-block;padding:15px 32px;${gf()}font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#000000;text-decoration:none;border-radius:999px;">${esc(text)}</a>
      </td></tr>
    </table>
  </td></tr>`;

const glassUrl = (url) =>
  `<tr><td class="pad" style="padding:14px 36px 0 36px;${gf()}font-size:12px;color:${GLASS.faint};">${esc(url)}</td></tr>`;

/* Numbered or titled lines, for what is in a portal or what happens next. */
function glassList(items, numbered) {
  const rows = items.map(([title, text], i) => `
    <tr>
      ${numbered ? `<td width="34" valign="top" style="width:34px;padding:0 0 18px 0;${gf()}font-size:14px;font-weight:500;color:${GLASS.faint};">${String(i + 1).padStart(2, "0")}</td>` : ""}
      <td valign="top" style="padding:0 0 18px 0;${gf()}font-size:14px;line-height:1.6;color:${GLASS.ink};">
        <strong style="font-weight:500;color:${GLASS.ink};">${esc(title || "")}</strong><br>
        <span style="color:${GLASS.dim};">${esc(text || "")}</span>
      </td>
    </tr>`).join("");
  return `<tr><td class="pad" style="padding:16px 36px 0 36px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;">${rows}</table>
  </td></tr>`;
}

/* The studio's own signature, or a plain line of small print. */
const glassSignature = () =>
  `<tr><td class="pad" style="padding:34px 36px 36px 36px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;border-top:1px solid ${GLASS.rule};">
      <tr><td style="padding:20px 0 0 0;${gf()}font-size:14px;font-weight:500;color:${GLASS.ink};">Noir au Noir</td></tr>
      <tr><td style="padding:4px 0 0 0;${gf()}font-size:12px;line-height:1.7;color:${GLASS.faint};">${STUDIO_LINE}<br><a href="mailto:${REPLY_TO}" style="color:${GLASS.quiet};text-decoration:underline;">${REPLY_TO}</a></td></tr>
    </table>
  </td></tr>`;

const glassFoot = (text) =>
  `<tr><td class="pad" style="padding:32px 36px 36px 36px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;border-top:1px solid ${GLASS.rule};">
      <tr><td style="padding:18px 0 0 0;${gf()}font-size:12px;line-height:1.6;color:${GLASS.faint};">${esc(text)}</td></tr>
    </table>
  </td></tr>`;

/* "Your reels are ready". */
function glassMail({ greeting, line, pane, button, closing }) {
  return glassShell([
    glassKicker(),
    glassHeading(greeting),
    glassText(esc(line)),
    glassPane(paneLabel(pane.label) + paneBig(pane.big) + paneSmall(esc(pane.sub), 24, GLASS.quiet)),
    glassButton(button.text, button.url),
    glassUrl(button.url),
    glassText(esc(closing), 30),
    glassSignature()
  ]);
}

/* ============ THE EDGE COPY ============ */
/* Every download is a read of the bucket, because the worker hands the
   file over itself. A delivery and a thumbnail never change under the
   same address, so Cloudflare is allowed to keep a copy: the second
   person to ask costs nothing and gets it faster. Transfers are left
   out on purpose, since they expire and are counted.

   The stored copy says public, because a cache will not keep anything
   marked private. What goes back to the client still says private, so
   nothing in between holds on to a client's film. */
const EDGE_DELIVERY = 3600;
const EDGE_THUMB = 86400;

async function edgeHit(request) {
  if (!request || request.method !== "GET") return null;
  try {
    return (await caches.default.match(request)) || null;
  } catch (err) {
    console.log("cache read failed:", String(err));
    return null;
  }
}

function edgeKeep(request, response, ctx) {
  if (!request || request.method !== "GET" || !ctx) return;
  try {
    ctx.waitUntil(caches.default.put(request, response));
  } catch (err) {
    // a cache that refuses is no reason to fail the download
    console.log("cache write failed:", String(err));
  }
}

/* Same bytes, dressed as a download and marked for this browser only. */
function asDownload(response, name) {
  const headers = new Headers(response.headers);
  headers.set("Content-Disposition", 'attachment; filename="' + name.replace(/"/g, "") + '"');
  headers.set("Cache-Control", "private, max-age=" + EDGE_DELIVERY);
  return new Response(response.body, { status: response.status, headers });
}

async function serveDelivery(url, env, request, ctx) {
  if (!env.DELIVERIES) return new Response("storage is not connected", { status: 503 });

  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const month = String(url.searchParams.get("month") || "");
  const name = safeName(url.searchParams.get("name"));
  if (!CLIENT_RE.test(client) || !MONTH_RE.test(month) || !name) {
    return new Response("unknown file", { status: 400 });
  }

  const range = request.headers.get("Range");
  if (range) return servePart(env, deliveryKey(client, month, name), range);

  const held = await edgeHit(request);
  // download rather than open, and never under a name the URL invented
  if (held) return asDownload(held, name);

  const object = await env.DELIVERIES.get(deliveryKey(client, month, name));
  if (!object) return new Response("not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=" + EDGE_DELIVERY);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Accept-Ranges", "bytes");

  const kept = new Response(object.body, { headers });
  edgeKeep(request, kept.clone(), ctx);
  return asDownload(kept, name);
}

/* A film played in a page, rather than downloaded, asks for itself in
   pieces, and Safari on an iPhone plays nothing from a server that will
   not answer in pieces. The pieces come straight from storage rather
   than from the edge copy, which only ever holds the whole file. */
async function servePart(env, key, header) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === "" && m[2] === "")) return new Response("bad range", { status: 416 });

  const range = m[1] === ""
    ? { suffix: Number(m[2]) }
    : m[2] === ""
      ? { offset: Number(m[1]) }
      : { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 };
  if (range.length !== undefined && range.length < 1) return new Response("bad range", { status: 416 });

  let object;
  try {
    object = await env.DELIVERIES.get(key, { range });
  } catch {
    // asked for bytes past the end
    const head = await env.DELIVERIES.head(key);
    if (!head) return new Response("not found", { status: 404 });
    return new Response("bad range", { status: 416, headers: { "Content-Range": "bytes */" + head.size } });
  }
  if (!object) return new Response("not found", { status: 404 });

  const size = object.size;
  const start = object.range && "offset" in object.range ? object.range.offset
    : range.suffix !== undefined ? Math.max(0, size - range.suffix) : range.offset;
  const length = object.range && "length" in object.range ? object.range.length
    : size - start;
  const end = Math.min(size - 1, start + length - 1);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Cache-Control", "private, max-age=" + EDGE_DELIVERY);
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(object.body, { status: 206, headers });
}

/* ============ REFERRAL PARTNERS ============ */
/* A photographer gets their own page, with their name on it, to send
   to their own clients. Since a fee is paid per client who books, the
   thing that actually matters is attribution: who sent whom. So opens
   are counted and bookings are tied back to the link they came from. */

/* A partner link is meant to be handed around, so it reads as a name
   rather than a random string. That makes it guessable, which is fine:
   behind it is a page about the studio with somebody's name on it, and
   nothing that matters is decided by holding one. */
const PARTNER_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

const PARTNER_PREFIX = "_ref/";
const partnerKey = (id) => "_ref/" + id + ".json";

/* Partner links were random strings before they were names, and the
   ones made back then are still real pages somebody may be holding.
   So anything that takes an existing id accepts either shape. Making
   a new one is still strictly a name.

   This is not academic: for a while the older partners could not be
   read and could not be deleted, and the dashboard showed the delete
   quietly doing nothing. */
const partnerIdOk = (id) => PARTNER_RE.test(id) || TRANSFER_RE.test(id);

function slugify(name) {
  return String(name || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")   // Dubois, Dubois
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/* First come, first served, and never silently overwriting somebody
   else's page. A second Marie becomes marie-2. */
async function freePartnerSlug(env, wanted) {
  for (let n = 1; n <= 20; n++) {
    const id = n === 1 ? wanted : wanted + "-" + n;
    if (!PARTNER_RE.test(id)) return "";   // a new one is always a name
    const existing = await env.DELIVERIES.get(partnerKey(id));
    if (!existing) return id;
  }
  return "";
}

/* Reading records out of storage.

   Eight functions did the same three things: fetch the key, parse it,
   and treat anything unreadable as missing rather than as a crash.
   Four more did it to every object under a prefix. That rule matters
   and is easy to get subtly wrong in the ninth copy, so it lives in
   one place. */
async function readRecord(env, key) {
  const object = await env.DELIVERIES.get(key);
  if (!object) return null;
  try {
    return await object.json();
  } catch {
    // a record nobody can parse is a record nobody has
    return null;
  }
}

async function readAllRecords(env, prefix, limit = 1000) {
  const listed = await env.DELIVERIES.list({ prefix, limit });
  const out = [];
  for (const o of listed.objects) {
    const record = await readRecord(env, o.key);
    // one broken record must never hide the rest
    if (record) out.push(record);
  }
  return out;
}

const readPartnerRecord = (env, id) => readRecord(env, partnerKey(id));

async function readPartner(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const id = String(url.searchParams.get("id") || "");
  if (!partnerIdOk(id)) return json({ error: "gone" }, 404, cors);

  const partner = await readPartnerRecord(env, id);
  if (!partner) return json({ error: "gone" }, 404, cors);

  // only what the page needs. The fee and the tally are his business.
  return json({
    name: partner.name || "",
    discount: partner.discount || "",
    note: partner.note || ""
  }, 200, cors);
}

async function listPartners(request, url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = url.searchParams.get("key") || request.headers.get("X-Studio-Key") || "";
  if (!await mayWrite(env, key)) return json({ error: "no" }, 403, cors);

  const records = await readAllRecords(env, "_ref/");
  const booked = await readBookings(env);
  // a partner is owed for anyone they sent who wanted a call, whether
  // that person took an hour or left a number
  const asked = await readAsks(env);

  // an unreadable record is already dropped by readAllRecords, so
  // there is nothing left here for a catch to do
  const partners = records.map((p) => {
    const theirs = [
      ...booked.filter((b) => b.ref === p.id),
      ...asked.filter((a) => a.ref === p.id)
    ];
    return {
      id: p.id,
      name: p.name || "",
      discount: p.discount || "",
      at: p.at || "",
      opens: p.opens || 0,
      lastOpen: p.lastOpen || "",
      calls: theirs.length,
      who: theirs.map((b) => ({ name: b.name, date: b.date || "", time: b.time || "" })),
      by: p.by || "",
      clients: Array.isArray(p.clients) ? p.clients : [],
      board: p.board || null
    };
  });

  partners.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return json({ partners }, 200, cors);
}

async function handlePartner(request, env, ctx, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const action = new URL(request.url).pathname.slice("/ref/".length);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400, cors);
  }

  /* Counting an open is public, because the page counting itself is
     the whole idea. It writes nothing a caller controls. */
  if (action === "seen") {
    const id = String(body.id || "");
    if (!partnerIdOk(id)) return json({ error: "gone" }, 404, cors);
    ctx.waitUntil(notePartnerOpen(env, id));
    return json({ ok: true }, 202, cors);
  }

  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  if (action === "new") {
    const name = String(body.name || "").trim().slice(0, 60);
    if (!name) return json({ error: "give it a name" }, 400, cors);

    const id = await freePartnerSlug(env, slugify(name));
    if (!id) return json({ error: "that name cannot be used as a link" }, 400, cors);

    // brought in by another partner, if that partner exists
    const by = String(body.by || "");
    const recruiter = partnerIdOk(by) ? await readPartnerRecord(env, by) : null;

    await env.DELIVERIES.put(partnerKey(id), JSON.stringify({
      id, name,
      discount: String(body.discount || "").trim().slice(0, 40),
      note: String(body.note || "").trim().slice(0, 300),
      opens: 0, lastOpen: "",
      by: recruiter ? by : "",
      clients: [],
      key: newBoardKey(),
      at: new Date().toISOString()
    }), { httpMetadata: { contentType: "application/json" } });

    return json({ ok: true, id }, 201, cors);
  }

  /* Who brought a partner in, and which clients a partner brought. The
     money follows from these two, so they are kept tight: a partner
     cannot be their own recruiter, a chain cannot loop back on itself,
     and a client belongs to one partner only. */
  if (action === "set") {
    const id = String(body.id || "");
    const partner = partnerIdOk(id) ? await readPartnerRecord(env, id) : null;
    if (!partner) return json({ error: "unknown partner" }, 404, cors);

    const all = await readAllRecords(env, PARTNER_PREFIX);
    const byId = new Map(all.map((p) => [p.id, p]));

    if ("by" in body) {
      const by = String(body.by || "");
      if (!by) {
        partner.by = "";
      } else {
        if (by === id || !byId.has(by)) return json({ error: "that recruiter is not a partner" }, 400, cors);
        // walk up from the new recruiter; meeting this partner means a loop
        let up = by;
        for (let hop = 0; up && hop < 20; hop++) {
          if (up === id) return json({ error: "that would make a loop" }, 400, cors);
          up = (byId.get(up) || {}).by || "";
        }
        partner.by = by;
      }
    }

    if ("clients" in body) {
      const wanted = [...new Set((Array.isArray(body.clients) ? body.clients : [])
        .map((c) => String(c || "").toLowerCase())
        .filter((c) => CLIENT_RE.test(c)))].slice(0, 50);

      // taken off any other partner first, so nobody is paid twice
      for (const other of all) {
        if (other.id === id || !Array.isArray(other.clients)) continue;
        const kept = other.clients.filter((c) => !wanted.includes(c));
        if (kept.length !== other.clients.length) {
          other.clients = kept;
          await env.DELIVERIES.put(partnerKey(other.id), JSON.stringify(other), {
            httpMetadata: { contentType: "application/json" }
          });
        }
      }
      partner.clients = wanted;
    }

    await env.DELIVERIES.put(partnerKey(id), JSON.stringify(partner), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true, by: partner.by || "", clients: partner.clients || [] }, 200, cors);
  }

  /* The private address of a partner's board. Made on first request for
     partners that existed before boards did. */
  if (action === "key") {
    const id = String(body.id || "");
    const partner = partnerIdOk(id) ? await readPartnerRecord(env, id) : null;
    if (!partner) return json({ error: "unknown partner" }, 404, cors);
    if (!partner.key) {
      partner.key = newBoardKey();
      await env.DELIVERIES.put(partnerKey(id), JSON.stringify(partner), {
        httpMetadata: { contentType: "application/json" }
      });
    }
    return json({ ok: true, key: partner.key }, 200, cors);
  }

  /* What each board shows. Worked out in the dashboard, which is the only
     place that can read the payments, and handed over here so a partner
     can read their own without a key to anything else. */
  if (action === "boards") {
    const boards = body.boards && typeof body.boards === "object" ? body.boards : {};
    const now = new Date().toISOString();
    let saved = 0;

    for (const [id, raw] of Object.entries(boards).slice(0, 200)) {
      const partner = partnerIdOk(id) ? await readPartnerRecord(env, id) : null;
      if (!partner || !raw || typeof raw !== "object") continue;
      partner.board = cleanBoard(raw, now);
      await env.DELIVERIES.put(partnerKey(id), JSON.stringify(partner), {
        httpMetadata: { contentType: "application/json" }
      });
      saved++;
    }
    return json({ ok: true, saved }, 200, cors);
  }

  if (action === "remove") {
    const id = String(body.id || "");
    if (!partnerIdOk(id)) return json({ error: "unknown partner" }, 400, cors);
    await env.DELIVERIES.delete(partnerKey(id));
    return json({ ok: true }, 200, cors);
  }

  return json({ error: "unknown action" }, 404, cors);
}

/* ============ EVERYONE WHO FILLED IN A FORM ============ */
/* A list he keeps: everybody who booked a call or asked to be rung, from
   any page. It outlives the booking, which is cancelled, archived or
   removed with its number, because the person is worth keeping after the
   call is not.

   One entry per person, not per submission: the same number, or failing
   that the same address, is the same person, so a second booking updates
   them and counts. Stored under _people/ in the bucket, which has no
   public address; read and removed only with the key. Never in a repo:
   those are public. */
const PEOPLE_PREFIX = "_people/";
const PEOPLE_DONE = "_people/_imported.json";

async function personId(phone, email) {
  const digits = String(phone || "").replace(/\D/g, "");
  // the last nine digits, so +32 470 12 34 56 and 0470 12 34 56 are one
  const basis = digits.length >= 8 ? "tel:" + digits.slice(-9) : "mail:" + String(email || "").trim().toLowerCase();
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(basis));
  return [...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function rememberPerson(env, record, source, at) {
  try {
    if (!env.DELIVERIES || !record) return;
    if (!record.phone && !record.email) return;
    const id = await personId(record.phone, record.email);
    const key = PEOPLE_PREFIX + id + ".json";
    const when = at || record.at || new Date().toISOString();
    const known = (await readRecord(env, key)) || { id, first: when, count: 0, sources: [] };

    // the newest details win, but an empty field never wipes a known one
    known.name = String(record.name || known.name || "").slice(0, 80);
    known.phone = String(record.phone || known.phone || "").slice(0, 30);
    known.email = String(record.email || known.email || "").slice(0, 120);
    if (record.ref) known.ref = record.ref;
    if (record.event) {
      known.events = Array.isArray(known.events) ? known.events : [];
      if (!known.events.includes(record.event)) known.events.push(record.event);
    }
    if (!known.sources.includes(source)) known.sources.push(source);
    known.count = (known.count || 0) + 1;
    if (when < known.first) known.first = when;
    if (!known.last || when > known.last) known.last = when;

    await env.DELIVERIES.put(key, JSON.stringify(known), { httpMetadata: { contentType: "application/json" } });
  } catch (err) {
    console.log("could not remember a person:", String(err));
  }
}

/* An event gallery asks a guest for a name and an email before it shows
   the photos, so the studio knows who was there and can reach them. That
   is all this does: it files the guest under Contacts, marked with the
   event. No key, since guests have none; the hidden field catches bots,
   and the per address write budget catches a flood. The gate itself is
   on the page: the photos are no more locked than any other delivery. */
async function joinEvent(request, env, ctx, cors) {
  let data;
  try { data = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (data.website) return json({ ok: true }, 201, cors);

  const client = String(data.client || "").toLowerCase();
  const name = String(data.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const email = String(data.email || "").trim().toLowerCase().slice(0, 120);
  if (!CLIENT_RE.test(client)) return json({ error: "unknown event" }, 400, cors);
  if (name.length < 2) return json({ error: "Your name, so we know who you are." }, 400, cors);
  if (!/^[^@\s]{1,64}@[^@\s]+\.[^@\s]{2,}$/.test(email)) return json({ error: "That email doesn't look complete." }, 400, cors);

  ctx.waitUntil(rememberPerson(env, { name, email, event: client }, "event"));
  return json({ ok: true }, 201, cors);
}

/* The first read files everybody already in the bookings and call-backs,
   so the list starts complete instead of from today. Once. */
async function importPeople(env) {
  if (await readRecord(env, PEOPLE_DONE)) return;
  const booked = await readBookings(env);
  const asked = await readAsks(env);
  for (const b of booked) await rememberPerson(env, b, b.reels ? "reels" : b.invite ? "invite" : "call", b.at);
  for (const a of asked) await rememberPerson(env, a, a.reels ? "reels" : "callback", a.at);
  await env.DELIVERIES.put(PEOPLE_DONE, JSON.stringify({ at: new Date().toISOString() }), {
    httpMetadata: { contentType: "application/json" }
  });
}

async function listPeople(request, url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = url.searchParams.get("key") || request.headers.get("X-Studio-Key") || "";
  if (!await mayWrite(env, key)) return json({ error: "no" }, 403, cors);

  await importPeople(env);
  const all = (await readAllRecords(env, PEOPLE_PREFIX)).filter((p) => p && p.id);
  all.sort((a, b) => String(b.last).localeCompare(String(a.last)));
  return json({ people: all }, 200, { ...cors, "Cache-Control": "no-store" });
}

async function removePerson(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);

  const id = String(body.id || "");
  if (!/^[0-9a-f]{16}$/.test(id)) return json({ error: "unknown person" }, 400, cors);
  await env.DELIVERIES.delete(PEOPLE_PREFIX + id + ".json");
  return json({ ok: true }, 200, cors);
}

/* ============ VIDEO CALLS ============ */
/* A call booked as video gets its own Zoom meeting, made the moment it
   is booked, moved with it and deleted with it. Zoom is reached with a
   Server-to-Server app on his account: three worker secrets he sets
   himself (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET), no
   sign-in step, nothing that expires.

   Behind it, one fixed link set in the dashboard (his personal room),
   used if Zoom is not set up or refuses. Either way the link only goes
   to someone who has booked: the page learns whether video is offered,
   never a link. Zoom failing never fails a booking. */
const VIDEO_KEY = "_call/video.json";
let zoomCache = null;

const zoomReady = (env) => !!(env.ZOOM_ACCOUNT_ID && env.ZOOM_CLIENT_ID && env.ZOOM_CLIENT_SECRET);

async function zoomToken(env) {
  if (zoomCache && zoomCache.until > Date.now()) return zoomCache.token;
  if (!zoomReady(env)) return "";
  const res = await fetch("https://zoom.us/oauth/token?grant_type=account_credentials&account_id=" +
    encodeURIComponent(String(env.ZOOM_ACCOUNT_ID).trim()), {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(String(env.ZOOM_CLIENT_ID).trim() + ":" + String(env.ZOOM_CLIENT_SECRET).trim()) }
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.access_token) {
    throw new Error("Zoom refused the keys (" + res.status + (out.reason || out.error ? ": " + (out.reason || out.error) : "") + ")");
  }
  zoomCache = { token: out.access_token, until: Date.now() + (Number(out.expires_in || 3600) - 120) * 1000 };
  return out.access_token;
}

// "2026-12-05", "14:30" -> the wall-clock start Zoom expects with a timezone
const zoomStart = (date, time) => date + "T" + (time || "09:00") + ":00";

async function zoomCall(env, method, path, body) {
  const token = await zoomToken(env);
  const res = await fetch("https://api.zoom.us/v2" + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (!res.ok) throw new Error("Zoom " + method + " " + res.status + ": " + text.slice(0, 200));
  return text ? JSON.parse(text) : {};
}

async function zoomMeeting(env, record) {
  const m = await zoomCall(env, "POST", "/users/me/meetings", {
    topic: "Call with Noir au Noir: " + record.name,
    type: 2,
    start_time: zoomStart(record.date, record.time),
    timezone: record.tz || SHOOT_TZ,
    duration: Number(record.minutes) || 20,
    agenda: record.note || "",
    settings: {
      // they may arrive a minute early; nobody should sit in a lobby
      join_before_host: true,
      jbh_time: 5,
      waiting_room: false,
      host_video: true,
      participant_video: true
    }
  });
  return { id: String(m.id), link: m.join_url || "" };
}

async function zoomStatus(env) {
  if (!zoomReady(env)) return "off";
  try { await zoomToken(env); return "ok"; } catch (err) { return String(err.message || err); }
}

function videoName(link) {
  const host = (() => { try { return new URL(link).hostname; } catch { return ""; } })();
  if (/(^|\.)zoom\.us$/.test(host)) return "Zoom";
  if (host === "meet.google.com") return "Google Meet";
  if (/(^|\.)whereby\.com$/.test(host)) return "Whereby";
  if (/teams\.(microsoft|live)\.com$/.test(host)) return "Teams";
  return "video call";
}

function callHow(record) {
  if (record.via === "video") return record.meet ? " · " + videoName(record.meet) + ", link below" : " · video call, the link follows by email";
  return record.phone ? " · I will call you on " + record.phone : "";
}
function callHowText(record) {
  if (record.via === "video") return record.meet ? videoName(record.meet) + ": " + record.meet : "A video call. The link follows by email.";
  return record.phone ? "I will call you on " + record.phone + "." : "";
}

function theirTimeLine(record) {
  if (!record.guestTz || record.guestTz === (record.tz || SHOOT_TZ)) return "";
  const g = guestWhen(record);
  return "Their time: " + esc(g.time) + " " + esc(g.label) + (g.date !== record.date ? ", " + esc(prettyDate(g.date)) : "");
}

async function videoLink(env) {
  const held = await readRecord(env, VIDEO_KEY);
  return held && held.link || "";
}

async function videoOffered(env, cors) {
  if (!env.DELIVERIES) return json({ on: false, tz: SHOOT_TZ }, 200, cors);
  const [link, tz] = await Promise.all([videoLink(env), callTz(env)]);
  if (zoomReady(env)) return json({ on: true, name: "Zoom", tz }, 200, cors);
  return json({ on: !!link, name: link ? videoName(link) : "", tz }, 200, cors);
}

async function readVideoLink(request, env, cors) {
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key || !await mayWrite(env, key)) return json({ error: "no" }, 403, cors);
  const link = await videoLink(env);
  return json({ link, name: link ? videoName(link) : "", zoom: await zoomStatus(env) },
    200, { ...cors, "Cache-Control": "no-store" });
}

async function saveVideoLink(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  const link = String(body.link || "").trim();
  if (!link) {
    await env.DELIVERIES.delete(VIDEO_KEY);
    return json({ ok: true, link: "" }, 200, cors);
  }
  let parsed;
  try { parsed = new URL(link); } catch { return json({ error: "that is not a link" }, 400, cors); }
  if (parsed.protocol !== "https:" || link.length > 300) return json({ error: "the link must start with https://" }, 400, cors);
  await env.DELIVERIES.put(VIDEO_KEY, JSON.stringify({ link, at: new Date().toISOString() }));
  return json({ ok: true, link, name: videoName(link) }, 200, cors);
}

async function saveBookingRecord(env, record) {
  await env.DELIVERIES.put(bookingKey(record.id), JSON.stringify(record), {
    httpMetadata: { contentType: "application/json" }
  });
}

async function addMeet(env, record) {
  if (record.via !== "video") return;
  if (zoomReady(env)) {
    try {
      const m = await zoomMeeting(env, record);
      record.zoom = m.id;
      record.meet = m.link;
    } catch (err) {
      console.log("zoom create failed:", String(err));
      await telegram(env, "<b>Zoom did not make the meeting</b>\n" + esc(String(err.message || err)).slice(0, 300) +
        "\nThe call is booked; it uses your fixed link if you set one.");
    }
  }
  try {
    if (!record.meet) record.meet = await videoLink(env);
    await saveBookingRecord(env, record);
  } catch (err) {
    console.log("video link error:", String(err));
  }
}

// the same meeting at its new time; a call without one gets one now
async function moveMeet(env, record) {
  if (record.via !== "video") return;
  if (!record.zoom) { if (!record.meet) return addMeet(env, record); return; }
  try {
    await zoomCall(env, "PATCH", "/meetings/" + encodeURIComponent(record.zoom), {
      start_time: zoomStart(record.date, record.time),
      timezone: record.tz || SHOOT_TZ,
      duration: Number(record.minutes) || 20
    });
  } catch (err) {
    console.log("zoom move failed:", String(err));
    await telegram(env, "<b>Zoom did not move the meeting</b> for " + esc(record.name) +
      ". The link still works; change the time in Zoom if it matters.");
  }
}

async function dropMeet(env, record) {
  try {
    await zoomCall(env, "DELETE", "/meetings/" + encodeURIComponent(record.zoom));
  } catch (err) {
    console.log("zoom delete failed:", String(err));
  }
}

/* ============ GEAR ============ */
/* The studio's gear, the kit each kind of shoot takes, and the packing
   list of every shoot, as one record. One person edits it, so the whole
   thing is read and saved at once and the last save wins. Private: it
   needs the studio key both ways, because a list of cameras is also a
   list of what is worth stealing. */
const GEAR_KEY = "_gear/studio.json";
const GEAR_MAX = 300000;

async function readGear(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot read this studio" }, 403, cors);
  const gear = await readRecord(env, GEAR_KEY);
  return json({ gear: gear || null }, 200, { ...cors, "Cache-Control": "no-store" });
}

async function saveGear(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);
  const text = await request.text();
  if (text.length > GEAR_MAX) return json({ error: "the gear list is too big" }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  const gear = body && body.gear;
  if (!gear || !Array.isArray(gear.items) || !Array.isArray(gear.shoots) || typeof gear.kits !== "object") {
    return json({ error: "that is not a gear list" }, 400, cors);
  }
  gear.saved = new Date().toISOString();
  await env.DELIVERIES.put(GEAR_KEY, JSON.stringify(gear));
  return json({ ok: true, saved: gear.saved }, 200, cors);
}

/* ============ THE DESK ============ */
/* What the control room keeps about his own work: the people he is
   trying to win (leads) and the sheet for each shoot day (days). One
   object per record, so two devices saving at once cannot undo each
   other. Behind the studio key both ways: these are names and numbers. */
const DESK_KINDS = { lead: "_desk/leads/", day: "_desk/days/" };
const DESK_ID = /^[A-Za-z0-9_-]{4,80}$/;
const DESK_MAX = 20000;
const NOTE_PREFIX = "_notes/";
const REFUSED_KEY = "_desk/refused.json";

// like readAllRecords, but all at once: this answers a page he is waiting for
async function readMany(env, prefix) {
  const listed = await env.DELIVERIES.list({ prefix, limit: 800 });
  const got = await Promise.all(listed.objects.map((o) => readRecord(env, o.key)));
  return got.filter(Boolean);
}

async function deskRefuses(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot open this studio" }, 403, cors);
  return null;
}

async function readDesk(request, env, cors) {
  const no = await deskRefuses(request, env, cors);
  if (no) return no;
  const [leads, days, notes, refused, proposals] = await Promise.all([
    readMany(env, DESK_KINDS.lead),
    readMany(env, DESK_KINDS.day),
    readMany(env, NOTE_PREFIX),
    readRecord(env, REFUSED_KEY),
    proposalState(env, true)
  ]);
  return json({
    leads, days,
    notes: notes.sort((a, b) => String(b.made).localeCompare(String(a.made))),
    refused: (refused && refused.list) || [],
    proposals
  }, 200, { ...cors, "Cache-Control": "no-store" });
}

async function handleDesk(request, env, cors) {
  const no = await deskRefuses(request, env, cors);
  if (no) return no;

  const action = new URL(request.url).pathname.slice("/desk/".length);
  const text = await request.text();
  if (text.length > DESK_MAX) return json({ error: "that is too long to keep" }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (!body || typeof body !== "object") return json({ error: "invalid JSON" }, 400, cors);

  if (action === "save" || action === "remove") {
    const folder = Object.hasOwn(DESK_KINDS, body.kind) ? DESK_KINDS[body.kind] : "";
    const id = String((body.record && body.record.id) || body.id || "");
    if (!folder || !DESK_ID.test(id)) return json({ error: "unknown record" }, 400, cors);
    if (action === "remove") {
      await env.DELIVERIES.delete(folder + id + ".json");
      return json({ ok: true }, 200, cors);
    }
    if (!body.record || typeof body.record !== "object") return json({ error: "nothing to save" }, 400, cors);
    const record = { ...body.record, id, saved: new Date().toISOString() };
    await env.DELIVERIES.put(folder + id + ".json", JSON.stringify(record));
    return json({ ok: true, record }, 200, cors);
  }

  if (action === "note") {
    const client = String(body.client || "");
    const id = String(body.id || "");
    if (!CLIENT_RE.test(client) || !DESK_ID.test(id)) return json({ error: "unknown note" }, 400, cors);
    const at = NOTE_PREFIX + client + "/" + id + ".json";
    if (body.remove) { await env.DELIVERIES.delete(at); return json({ ok: true }, 200, cors); }
    const note = await readRecord(env, at);
    if (!note) return json({ error: "gone" }, 404, cors);
    note.done = !!body.done;
    await env.DELIVERIES.put(at, JSON.stringify(note));
    return json({ ok: true }, 200, cors);
  }

  if (action === "refused") {
    const kept = (await readRecord(env, REFUSED_KEY)) || { list: [] };
    kept.list = (kept.list || []).filter((r) => r.id !== String(body.id || ""));
    await env.DELIVERIES.put(REFUSED_KEY, JSON.stringify(kept));
    return json({ ok: true }, 200, cors);
  }

  return json({ error: "unknown action" }, 404, cors);
}

/* Several things in a row from one place become one Telegram message,
   edited as they arrive, instead of a buzz for each. */
async function groupedPing(env, name, head, line, onlyIfFresh) {
  const key = "_desk/ping/" + name + ".json";
  const was = await readRecord(env, key);
  const fresh = !!(was && was.msg && Date.now() - Date.parse(was.last || 0) < 10 * 60 * 1000);
  if (onlyIfFresh && !fresh) return;
  const lines = (fresh ? was.lines || [] : []).concat(line).slice(-20);
  const text = "<b>" + esc(head) + "</b>\n\n" + lines.map(esc).join("\n\n");
  let msg = fresh ? was.msg : 0;
  if (msg && !await telegramEdit(env, msg, text)) msg = 0;
  if (!msg) msg = await telegramSend(env, text);
  await env.DELIVERIES.put(key, JSON.stringify({ msg, last: new Date().toISOString(), lines }));
}

/* ============ SOMEBODY COULD NOT BOOK ============ */
/* From 29 Nov to 29 Dec 2026 everybody in Belgium was refused by the
   booking page and nothing said so. Now a refusal is written down and
   sent to Telegram, with whatever they typed, so he can ring them. When
   the same address gets through afterwards it is marked as solved. */
async function watchedCall(request, env, ctx, cors) {
  const action = new URL(request.url).pathname.slice("/call/".length);
  if (!["book", "move", "back"].includes(action)) return handleCall(request, env, ctx, cors);

  const copy = request.clone();
  let res;
  try {
    res = await handleCall(request, env, ctx, cors);
  } catch (err) {
    console.log("booking broke:", String(err));
    res = json({ error: "something broke on our side" }, 500, cors);
  }
  const answer = res.clone();
  ctx.waitUntil((async () => {
    try {
      const body = await copy.json().catch(() => null);
      if (body && !body.website) await noteBooking(env, action, body, answer);
    } catch (err) { console.log("could not note a booking:", String(err)); }
  })());
  return res;
}

async function noteBooking(env, action, body, answer) {
  if (!env.DELIVERIES) return;
  const kept = (await readRecord(env, REFUSED_KEY)) || { list: [] };
  const list = kept.list || [];
  const cut = (v, n) => String(v || "").replace(/\s+/g, " ").trim().slice(0, n);
  const email = cut(body.email, 120).toLowerCase();

  if (answer.ok) {
    const mine = email ? list.filter((r) => r.email === email && !r.solved) : [];
    if (!mine.length) return;
    for (const r of mine) r.solved = true;
    await env.DELIVERIES.put(REFUSED_KEY, JSON.stringify({ list }));
    await groupedPing(env, "refused", "Could not book a call", (mine[0].name || email) + " got through after all.", true);
    return;
  }

  let error = "";
  try { error = cut((await answer.json()).error, 120); } catch { /* the status says enough */ }
  const row = {
    id: newTransferId(), at: new Date().toISOString(), action, status: answer.status, error,
    name: cut(body.name, 60), email, phone: cut(body.phone, 30),
    date: cut(body.date, 10), time: cut(body.time, 5), tz: guestZone(body.guestTz)
  };
  // a move carries only its secret, and a dead link is not a lost booking
  if (action === "move" && answer.status === 404) return;

  await env.DELIVERIES.put(REFUSED_KEY, JSON.stringify({ list: [row, ...list].slice(0, 50) }));
  await groupedPing(env, "refused", "Could not book a call", [
    row.name || (action === "move" ? "Somebody moving their call" : "Somebody"),
    [row.phone, row.email].filter(Boolean).join(", "),
    [row.date, row.time].filter(Boolean).join(" ") + (row.tz ? " (they are in " + tzLabel(row.tz) + ")" : ""),
    "Reason: " + (error || "error " + answer.status)
  ].filter((x) => x.trim()).join("\n"));
}

/* ============ NOTES ON A FILM ============ */
/* A client watches a delivered film on their page, stops it, and writes
   what should change at that moment. Open like the delivery itself:
   whoever can watch the film can write about it. It only lands on a
   file that exists, and a client can never fill the store. */
const NOTES_PER_CLIENT = 200;

async function readNotes(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const client = String(url.searchParams.get("client") || "").toLowerCase();
  const month = String(url.searchParams.get("month") || "");
  const name = safeName(url.searchParams.get("name"));
  if (!CLIENT_RE.test(client) || !MONTH_RE.test(month) || !name) return json({ error: "unknown film" }, 400, cors);
  const notes = (await readMany(env, NOTE_PREFIX + client + "/"))
    .filter((n) => n.month === month && n.name === name)
    .sort((a, b) => a.at - b.at)
    .map((n) => ({ at: n.at, text: n.text, done: !!n.done }));
  return json({ notes }, 200, { ...cors, "Cache-Control": "no-store" });
}

async function takeNote(request, env, ctx, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (!body || typeof body !== "object") return json({ error: "invalid JSON" }, 400, cors);
  if (body.website) return json({ ok: true }, 201, cors);

  const client = String(body.client || "").toLowerCase();
  const month = String(body.month || "");
  const name = safeName(body.name);
  const text = String(body.text || "").trim().slice(0, 500);
  const at = Math.max(0, Math.min(36000, Math.round(Number(body.at) || 0)));
  if (!CLIENT_RE.test(client) || !MONTH_RE.test(month) || !name) return json({ error: "unknown film" }, 400, cors);
  if (!text) return json({ error: "write what should change" }, 400, cors);
  // the example portal shows how it works and keeps nothing
  if (DEMO_CLIENTS.includes(client)) return json({ ok: true }, 201, cors);

  if (!await env.DELIVERIES.head(deliveryKey(client, month, name))) return json({ error: "unknown film" }, 404, cors);
  const have = await env.DELIVERIES.list({ prefix: NOTE_PREFIX + client + "/", limit: NOTES_PER_CLIENT });
  if (have.objects.length >= NOTES_PER_CLIENT) return json({ error: "too many notes, mail us instead" }, 409, cors);

  const note = { id: newTransferId(), client, month, name, at, text, done: false, made: new Date().toISOString() };
  await env.DELIVERIES.put(NOTE_PREFIX + client + "/" + note.id + ".json", JSON.stringify(note));
  const clock = Math.floor(at / 60) + ":" + String(at % 60).padStart(2, "0");
  ctx.waitUntil(groupedPing(env, "note-" + client, "Changes asked by " + client.toUpperCase(), name + " at " + clock + "\n" + text)
    .catch((err) => console.log("could not ping a note:", String(err))));
  return json({ ok: true }, 201, cors);
}

/* ============ THE INTERN'S QUESTIONNAIRE ============ */
/* noiraunoir.com/stage/#<key>. The link carries a key and only its hash
   is kept here, so the source gives nothing away and nobody without the
   link can send anything. Answers are stored first and told second: a
   Telegram that is down costs a delay, never the answers. */
const INTAKE_HASH = "a37c164ecfa8906ff80c0f6e9a430ce1ec1e899d48bf962d34b44a68cb459e0f";
const INTAKE_PREFIX = "_intake/";
const INTAKE_UNTOLD = INTAKE_PREFIX + "untold.json";
const INTAKE_ID = /^[a-z0-9]{12,24}$/;
const INTAKE_FILE = /\.(pdf|docx?|pptx?|xlsx?|jpe?g|png|webp)$/i;
const INTAKE_FILE_MAX = 15 * 1024 * 1024;
const INTAKE_FILES = 8;

async function intakeKeyOk(key) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(key || "")));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("") === INTAKE_HASH;
}

async function takeIntake(request, env, ctx, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  if (Number(request.headers.get("Content-Length") || 0) > 200000) return json({ error: "too long" }, 413, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (!body || typeof body !== "object") return json({ error: "invalid JSON" }, 400, cors);
  if (!await intakeKeyOk(body.key)) return json({ error: "unknown link" }, 403, cors);

  const id = String(body.id || "");
  const answers = (Array.isArray(body.answers) ? body.answers : []).slice(0, 120).map((a) => ({
    id: String((a && a.id) || "").slice(0, 40),
    part: String((a && a.part) || "").slice(0, 80),
    q: String((a && a.q) || "").slice(0, 300),
    a: String((a && a.a) || "").trim().slice(0, 4000)
  })).filter((a) => a.id && a.q);
  const get = (k) => (answers.find((a) => a.id === k) || {}).a || "";
  if (!INTAKE_ID.test(id) || !get("naam")) return json({ error: "a name is needed" }, 400, cors);

  const key = INTAKE_PREFIX + id + ".json";
  const again = !!await env.DELIVERIES.head(key);
  const record = { id, sent: new Date().toISOString(), again, answers };
  await env.DELIVERIES.put(key, JSON.stringify(record));
  ctx.waitUntil((async () => {
    if (!await tellIntake(env, record)) await env.DELIVERIES.put(INTAKE_UNTOLD, JSON.stringify({ id, tries: 1 }));
  })().catch((err) => console.log("could not tell an intake:", String(err))));
  return json({ ok: true }, 201, cors);
}

/* The short version to read on a phone, then everything as one file. */
async function tellIntake(env, record) {
  const get = (k) => (record.answers.find((a) => a.id === k) || {}).a || "";
  const open = record.answers.filter((a) => !a.a);
  const line = (label, k) => get(k) ? "\n<b>" + label + ":</b> " + esc(get(k).slice(0, 350)) : "";
  const ok = await telegram(env, "<b>" + (record.again ? "Intern form, new version" : "Intern form filled in") + "</b>\n" + esc(get("naam").slice(0, 100)) +
    line("School", "school") + line("Starts", "start") + line("Days a week", "dagen") + line("Main goal", "hoofddoel") + line("First idea", "idee1") + line("Budget", "budget") +
    "\n\n" + (record.answers.length - open.length) + " of " + record.answers.length + " questions answered. Everything is in the file below.");
  if (!ok) return false;

  let text = "# Stage bij Noir au Noir: " + get("naam") + "\nVerstuurd: " + record.sent + "\n", part = "";
  for (const a of record.answers) {
    if (a.part !== part) { part = a.part; text += "\n\n## " + part + "\n"; }
    text += "\n**" + a.q + "** [" + a.id + "]\n" + (a.a || "(niet ingevuld)") + "\n";
  }
  return telegramFile(env, new Blob([text], { type: "text/markdown" }), "stage-" + (safeName(get("naam").replace(/\s+/g, "-")) || "antwoorden").slice(0, 40) + ".md", "");
}

async function telegramFile(env, blob, name, caption) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  try {
    const form = new FormData();
    form.set("chat_id", env.TELEGRAM_CHAT_ID);
    if (caption) form.set("caption", caption);
    form.set("document", blob, name);
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
    if (!res.ok) console.log("telegram file failed:", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.log("telegram file error:", String(err));
    return false;
  }
}

/* Runs with the ten minute clock while something is still untold. */
async function retellIntake(env) {
  const found = env.DELIVERIES && await env.DELIVERIES.get(INTAKE_UNTOLD);
  if (!found) return;
  const { id, tries } = await found.json();
  const kept = INTAKE_ID.test(id) && await env.DELIVERIES.get(INTAKE_PREFIX + id + ".json");
  if (!kept || await tellIntake(env, await kept.json()) || tries >= 100) await env.DELIVERIES.delete(INTAKE_UNTOLD);
  else await env.DELIVERIES.put(INTAKE_UNTOLD, JSON.stringify({ id, tries: tries + 1 }));
}

/* One file, sent after the answers: kept, and passed on to Telegram. */
async function takeIntakeFile(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const q = new URL(request.url).searchParams;
  if (!await intakeKeyOk(q.get("key"))) return json({ error: "unknown link" }, 403, cors);
  const id = String(q.get("id") || ""), name = safeName(q.get("name"));
  if (!INTAKE_ID.test(id) || !name || !INTAKE_FILE.test(name)) return json({ error: "this kind of file is not accepted" }, 400, cors);
  if (Number(request.headers.get("Content-Length") || 0) > INTAKE_FILE_MAX) return json({ error: "too big" }, 413, cors);
  const sent = await env.DELIVERIES.get(INTAKE_PREFIX + id + ".json");
  if (!sent) return json({ error: "send the answers first" }, 409, cors);

  const folder = INTAKE_PREFIX + "files/" + id + "/";
  const have = await env.DELIVERIES.list({ prefix: folder, limit: INTAKE_FILES + 1 });
  if (have.objects.length >= INTAKE_FILES && !have.objects.some((o) => o.key === folder + name)) return json({ error: "too many files" }, 409, cors);
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > INTAKE_FILE_MAX) return json({ error: "too big" }, 413, cors);
  await env.DELIVERIES.put(folder + name, bytes);
  const who = ((await sent.json()).answers.find((a) => a.id === "naam") || {}).a || "";
  const told = await telegramFile(env, new Blob([bytes]), name, "From the intern form: " + who.slice(0, 100));
  return json({ ok: true, told }, 201, cors);
}

/* A file that did not make it. The form says so here, so it never goes
   unnoticed that answers came in without their files. */
async function takeIntakeTrouble(request, env, cors) {
  const text = await request.text();
  if (text.length > 4000) return json({ error: "too long" }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (!body || !await intakeKeyOk(body.key)) return json({ error: "unknown link" }, 403, cors);
  const cut = (v, n) => esc(String(v || "").replace(/\s+/g, " ").trim().slice(0, n));
  if (!cut(body.name, 120)) return json({ error: "a file name is needed" }, 400, cors);
  const told = await telegram(env, "<b>Intern form: a file did not arrive</b>\n" + cut(body.name, 120) + (cut(body.who, 100) ? "\nFrom: " + cut(body.who, 100) : "") +
    "\nReason: " + (cut(body.why, 200) || "unknown") + "\n\nAsk for it by WhatsApp or mail if it does not follow.");
  return json({ ok: true, told: !!told }, 201, cors);
}

/* ============ PAPERWORK ============ */
/* Releases and NDAs: he makes a form in the dashboard, people read and
   sign it on noiraunoir.com/sign/#<id>. A form holds its own copy of the
   text and never changes afterwards, and a signature is kept together
   with exactly what was on the screen. What somebody signed is never
   overwritten: the same signature sent twice is answered, not stored.

   Names sit in the metadata of each file as well, so the list for the
   dashboard is one read and not one per signature. */
const PAPER_FORMS = "_paper/forms/";
const PAPER_SIGNED = "_paper/signed/";
const PAPER_ID = /^[A-Za-z0-9_-]{8,40}$/;
const PAPER_KINDS = ["camera", "place", "nda"];
const PAPER_PEOPLE = 300;
const PAPER_INK = /^data:image\/png;base64,[A-Za-z0-9+/]{200,200000}={0,2}$/;

const paperCut = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);

async function readPaper(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const id = String(url.searchParams.get("id") || "");
  const form = PAPER_ID.test(id) && await readRecord(env, PAPER_FORMS + id + ".json");
  if (!form) return json({ error: "unknown form" }, 404, cors);
  if (form.closed) return json({ error: "closed" }, 410, cors);
  const { shoot, ...open } = form;
  return json({ form: open }, 200, { ...cors, "Cache-Control": "no-store" });
}

async function signPaper(request, env, ctx, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const text = await request.text();
  if (text.length > 450000) return json({ error: "too long" }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (!body || typeof body !== "object") return json({ error: "invalid JSON" }, 400, cors);
  if (body.website) return json({ ok: true }, 201, cors);

  const formId = String(body.form || ""), id = String(body.id || "");
  if (!PAPER_ID.test(formId) || !PAPER_ID.test(id)) return json({ error: "unknown form" }, 404, cors);
  const form = await readRecord(env, PAPER_FORMS + formId + ".json");
  if (!form) return json({ error: "unknown form" }, 404, cors);

  const key = PAPER_SIGNED + formId + "/" + id + ".json";
  const before = await readRecord(env, key);
  if (before) return json({ ok: true, at: before.at }, 200, cors);
  if (form.closed) return json({ error: "closed" }, 410, cors);

  const p = body.person && typeof body.person === "object" ? body.person : {};
  const person = { name: paperCut(p.name, 80), role: paperCut(p.role, 60), company: paperCut(p.company, 80), email: paperCut(p.email, 120), phone: paperCut(p.phone, 30) };
  const adult = body.adult === true;
  const guardian = paperCut(body.guardian, 80);
  if (person.name.length < 2 || !person.role) return json({ error: "a name and a role are needed" }, 400, cors);
  if (!person.email && !person.phone) return json({ error: "an email or phone number is needed" }, 400, cors);
  if (body.agree !== true || !PAPER_INK.test(String(body.ink || ""))) return json({ error: "a signature is needed" }, 400, cors);
  if (!adult && (form.kind !== "camera" || guardian.length < 2 || !PAPER_INK.test(String(body.guardianInk || "")))) return json({ error: "a parent or guardian has to sign too" }, 400, cors);

  const have = await env.DELIVERIES.list({ prefix: PAPER_SIGNED + formId + "/", limit: PAPER_PEOPLE });
  if (have.objects.length >= PAPER_PEOPLE) return json({ error: "this form is full" }, 409, cors);

  const { shoot, closed, saved, ...shown } = form;
  const record = {
    id, form: shown, person, adult, guardian: adult ? "" : guardian,
    ink: body.ink, guardianInk: adult ? "" : body.guardianInk,
    at: new Date().toISOString(), device: describeDevice(request.headers.get("User-Agent") || "")
  };
  await env.DELIVERIES.put(key, JSON.stringify(record), {
    customMetadata: { who: encodeURIComponent(JSON.stringify([person.name, person.role, record.at, adult ? 1 : 0])) }
  });
  ctx.waitUntil(groupedPing(env, "paper-" + formId, "Signed: " + form.title, person.name + ", " + person.role + (adult ? "" : " (under 18, " + guardian + " signed too)") + (form.project ? "\n" + form.project : ""))
    .catch((err) => console.log("could not tell a signature:", String(err))));
  return json({ ok: true, at: record.at }, 201, cors);
}

async function listPapers(request, env, cors) {
  const no = await deskRefuses(request, env, cors);
  if (no) return no;
  const forms = (await readMany(env, PAPER_FORMS)).map(({ text, points, ...f }) => ({ ...f, signed: [] }));
  const byId = new Map(forms.map((f) => [f.id, f]));
  let cursor;
  for (let page = 0; page < 5; page++) {
    const got = await env.DELIVERIES.list({ prefix: PAPER_SIGNED, include: ["customMetadata"], cursor });
    for (const o of got.objects) {
      const [form, file] = o.key.slice(PAPER_SIGNED.length).split("/");
      let who = [];
      try { who = JSON.parse(decodeURIComponent(o.customMetadata.who)); } catch { /* shown without a name rather than lost */ }
      if (byId.has(form)) byId.get(form).signed.push({ id: file.slice(0, -5), name: who[0] || "Name unknown", role: who[1] || "", at: who[2] || "", adult: who[3] !== 0 });
    }
    if (!got.truncated) break;
    cursor = got.cursor;
  }
  for (const f of forms) f.signed.sort((a, b) => b.at.localeCompare(a.at));
  forms.sort((a, b) => String(b.made).localeCompare(String(a.made)));
  return json({ forms }, 200, { ...cors, "Cache-Control": "no-store" });
}

// the whole signed document, for him only
async function readSigned(request, url, env, cors) {
  const no = await deskRefuses(request, env, cors);
  if (no) return no;
  const form = String(url.searchParams.get("form") || ""), id = String(url.searchParams.get("id") || "");
  const record = PAPER_ID.test(form) && PAPER_ID.test(id) && await readRecord(env, PAPER_SIGNED + form + "/" + id + ".json");
  return record ? json({ record }, 200, { ...cors, "Cache-Control": "no-store" }) : json({ error: "unknown signature" }, 404, cors);
}

async function handlePaper(request, env, cors) {
  const no = await deskRefuses(request, env, cors);
  if (no) return no;
  const action = new URL(request.url).pathname.slice("/papers/".length);
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }
  if (!body || typeof body !== "object") return json({ error: "invalid JSON" }, 400, cors);

  if (action === "new") {
    const text = String(body.text || "").trim();
    const title = paperCut(body.title, 120), company = paperCut(body.company, 100);
    if (!PAPER_KINDS.includes(body.kind) || !title || !company || text.length < 500 || text.length > 60000) return json({ error: "this form is not complete" }, 400, cors);
    const form = {
      id: newTransferId(), kind: body.kind, title, company, text,
      address: paperCut(body.address, 160), by: paperCut(body.by, 80), law: paperCut(body.law, 20),
      project: paperCut(body.project, 120), place: paperCut(body.place, 200), date: paperCut(body.date, 60),
      areas: paperCut(body.areas, 300), fee: paperCut(body.fee, 120), shoot: paperCut(body.shoot, 90),
      points: (Array.isArray(body.points) ? body.points : []).slice(0, 6).map((x) => paperCut(x, 300)),
      made: new Date().toISOString(), closed: false
    };
    await env.DELIVERIES.put(PAPER_FORMS + form.id + ".json", JSON.stringify(form));
    const { text: long, points, ...short } = form;
    return json({ ok: true, form: { ...short, signed: [] } }, 201, cors);
  }

  const id = String(body.id || "");
  const at = PAPER_FORMS + id + ".json";
  const form = PAPER_ID.test(id) && await readRecord(env, at);
  if (!form) return json({ error: "unknown form" }, 404, cors);

  if (action === "close") {
    form.closed = body.closed !== false;
    await env.DELIVERIES.put(at, JSON.stringify(form));
    return json({ ok: true }, 200, cors);
  }
  // one signature, for when somebody asks to be removed or it was a test
  if (action === "drop") {
    const sign = String(body.sign || "");
    if (!PAPER_ID.test(sign)) return json({ error: "unknown signature" }, 400, cors);
    await env.DELIVERIES.delete(PAPER_SIGNED + id + "/" + sign + ".json");
    return json({ ok: true }, 200, cors);
  }
  if (action === "remove") {
    const signed = await env.DELIVERIES.list({ prefix: PAPER_SIGNED + id + "/", limit: 1 });
    if (signed.objects.length) return json({ error: "people signed this form, close it instead" }, 409, cors);
    await env.DELIVERIES.delete(at);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: "unknown action" }, 404, cors);
}

/* ============ OFFER CODES ============ */
/* A short code worth free reels, for a limited number of days. Made in
   the dashboard, handed out by hand, typed on the reels page or opened
   from a link that carries it.

   Checked here and never on the page, so a code cannot be read out of
   the page source and an expired one is refused rather than trusted.
   A booking that carries a code has it checked again when it arrives,
   because the page could have been left open past the deadline. */
const CODE_RE = /^[A-Z0-9-]{4,20}$/;
const codeKey = (code) => "_code/" + code + ".json";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I to misread

function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return "REEL-" + [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

const cleanCode = (raw) => String(raw || "").trim().toUpperCase();

/* today, in the timezone the studio lives in, so a code "until Sunday"
   is still good on Sunday evening in Gent */
function todayInGent() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Brussels" });
}

/* The code if it exists and has not run out, otherwise null. */
async function liveCode(env, raw) {
  const code = cleanCode(raw);
  if (!code || !CODE_RE.test(code) || !env.DELIVERIES) return null;
  const record = await readRecord(env, codeKey(code));
  if (!record || record.until < todayInGent()) return null;
  return { code: record.code, freeReels: record.freeReels, until: record.until };
}

/* What was picked on the reels page, kept on the booking so the
   dashboard can turn it into a client without anything retyped. The
   free reels come from the code as checked here, never from the page. */
function cleanReels(raw, code) {
  if (!raw || typeof raw !== "object") return null;
  const count = Math.round(Number(raw.count));
  if (!(count >= 1 && count <= 30)) return null;
  return {
    count,
    free: code ? code.freeReels : 0,
    day: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.day || "")) ? String(raw.day) : "",
    place: String(raw.place || "").trim().slice(0, 80),
    price: Math.max(0, Math.min(1000, Number(raw.price) || 0))
  };
}

/* A reels booking arrives with a button that opens the dashboard on a
   confirm screen for it. One press there makes their One take portal. */
function confirmButton(kind, record) {
  if (!record.reels || record.client) return null;
  const day = record.reels.day ? prettyDate(record.reels.day) : "their day";
  return [{
    text: "Confirm " + day + " and make their portal",
    url: "https://noiraunoir.com/admin/#confirm=" + kind + ":" + encodeURIComponent(record.id)
  }];
}

function reelsLine(record) {
  const r = record.reels;
  if (!r) return "";
  return "<b>" + r.count + " reels" + (r.free ? " + " + r.free + " free" : "") + "</b>" +
    (r.day ? ", filming " + esc(prettyDate(r.day)) : "") +
    (r.place ? " at " + esc(r.place) : "");
}

function codeLine(record) {
  if (!record.code) return "";
  const c = record.code;
  return "<b>Code " + esc(c.code) + "</b>: " + c.freeReels + " reel" + (c.freeReels === 1 ? "" : "s") + " free";
}

/* Public: is this code good, and what is it worth. Nothing else, and
   the same answer for a code that never existed as for one that ran
   out, so trying codes teaches nobody anything. */
async function checkCode(url, env, cors) {
  const live = await liveCode(env, url.searchParams.get("c"));
  if (!live) return json({ error: "not a code, or it has run out" }, 404, cors);
  return json({ ok: true, code: live.code, freeReels: live.freeReels, until: live.until }, 200, cors);
}

async function listCodes(request, url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = url.searchParams.get("key") || request.headers.get("X-Studio-Key") || "";
  if (!await mayWrite(env, key)) return json({ error: "no" }, 403, cors);

  const all = await readAllRecords(env, "_code/");
  const booked = await readBookings(env);
  const asked = await readAsks(env);
  const used = (code) =>
    booked.filter((b) => b.code && b.code.code === code).length +
    asked.filter((a) => a.code && a.code.code === code).length;

  const today = todayInGent();
  const codes = all.map((c) => ({
    code: c.code, freeReels: c.freeReels, until: c.until, at: c.at || "",
    live: c.until >= today, used: used(c.code)
  })).sort((a, b) => String(b.at).localeCompare(String(a.at)));

  return json({ codes }, 200, cors);
}

async function handleCode(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const action = new URL(request.url).pathname.slice("/code/".length);

  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }

  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);

  if (action === "new") {
    const freeReels = Math.max(1, Math.min(5, Math.round(Number(body.freeReels) || 1)));
    const days = Math.max(1, Math.min(60, Math.round(Number(body.days) || 7)));

    let code = cleanCode(body.code);
    if (code && !CODE_RE.test(code)) return json({ error: "a code is 4 to 20 letters, numbers or dashes" }, 400, cors);
    if (code && await readRecord(env, codeKey(code))) return json({ error: "that code exists already" }, 409, cors);
    if (!code) {
      for (let tries = 0; tries < 5 && !code; tries++) {
        const made = newCode();
        if (!await readRecord(env, codeKey(made))) code = made;
      }
      if (!code) return json({ error: "could not make a free code, try again" }, 500, cors);
    }

    // valid through the last day, counted in Gent
    const until = new Date(todayInGent() + "T12:00:00Z");
    until.setUTCDate(until.getUTCDate() + days - 1);

    const record = { code, freeReels, until: until.toISOString().slice(0, 10), at: new Date().toISOString() };
    await env.DELIVERIES.put(codeKey(code), JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true, ...record }, 201, cors);
  }

  if (action === "remove") {
    const code = cleanCode(body.code);
    if (!CODE_RE.test(code)) return json({ error: "unknown code" }, 400, cors);
    await env.DELIVERIES.delete(codeKey(code));
    return json({ ok: true }, 200, cors);
  }

  return json({ error: "unknown action" }, 404, cors);
}

/* A board key is the whole lock on a partner's figures, so it is long
   and random: 128 bits, where a transfer link gets 72. */
function newBoardKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const BOARD_KEY_RE = /^[A-Za-z0-9_-]{20,40}$/;

const cents = (n) => Math.round((Number(n) || 0) * 100) / 100;

function cleanBoard(raw, now) {
  const rows = (list) => (Array.isArray(list) ? list : []).slice(0, 50).map((r) => ({
    name: String((r && r.name) || "").slice(0, 60),
    earned: cents(r && r.earned)
  }));
  return {
    earned: cents(raw.earned),
    paidOut: cents(raw.paidOut),
    owed: cents(raw.owed),
    thisMonth: cents(raw.thisMonth),
    clients: rows(raw.clients),
    recruits: rows(raw.recruits),
    share: cents(raw.share),
    recruitShare: cents(raw.recruitShare),
    months: Math.max(0, Math.min(120, Math.round(Number(raw.months) || 0))),
    updated: now
  };
}

/* A partner's own board, read with the key in their link. Only their
   figures and their name, never another partner's. */
async function readBoard(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const key = String(url.searchParams.get("key") || "");
  if (!BOARD_KEY_RE.test(key)) return json({ error: "gone" }, 404, cors);

  const all = await readAllRecords(env, PARTNER_PREFIX);
  const partner = all.find((p) => p.key && p.key === key);
  if (!partner) return json({ error: "gone" }, 404, cors);

  const booked = await readBookings(env);
  const asked = await readAsks(env);
  const calls = booked.filter((b) => b.ref === partner.id).length +
    asked.filter((a) => a.ref === partner.id).length;

  return json({
    id: partner.id,
    name: partner.name || "",
    opens: partner.opens || 0,
    calls,
    board: partner.board || null
  }, 200, cors);
}

async function notePartnerOpen(env, id) {
  try {
    const partner = await readPartnerRecord(env, id);
    if (!partner) return;
    partner.opens = (partner.opens || 0) + 1;
    partner.lastOpen = new Date().toISOString();
    await env.DELIVERIES.put(partnerKey(id), JSON.stringify(partner), {
      httpMetadata: { contentType: "application/json" }
    });
  } catch (err) {
    console.log("could not note a partner open:", String(err));
  }
}

/* ============ BOOKING A CALL ============ */
/* The same idea as a client picking a shoot date, pointed at someone
   who is not a client yet. You offer times, they take one, and it
   disappears so nobody can take it twice.

   Slots and bookings live in R2 rather than in a repo, because a
   booking carries a stranger's name and email and the repos are
   public. */

const SLOTS_KEY = "_call/slots.json";
const bookingKey = (id) => "_call/booked/" + id + ".json";
const slotId = (date, time) => date + "-" + String(time).replace(":", "");

async function readSlots(env) {
  const data = await readRecord(env, SLOTS_KEY);
  if (!data) return { slots: [], minutes: 20, note: "" };
  return {
    slots: Array.isArray(data.slots) ? data.slots : [],
    minutes: Number(data.minutes) || 20,
    note: String(data.note || "")
  };
}

/* ============ OPENING HOURS ============ */
/* The other way of offering a call. Instead of naming three times, he
   names the hours he is willing to be rung between and lets them pick
   a day and an hour out of that.

   Nothing downstream changes: the hours are turned into the same list
   of {date, time} that three hand picked slots produce, so booking,
   double booking, invitations, confirmations and the agenda all carry
   on working on one shape. */

const HOURS_KEY = "_call/hours.json";
const HOURS_STEP = 30; // minutes between the start times offered

const HOURS_DEFAULT = {
  on: false,
  days: [1, 2, 3, 4, 5],   // 0 is Sunday
  from: "10:00",
  to: "18:00",
  minutes: 30,
  notice: 12,              // hours of warning before the earliest one
  ahead: 21,               // how far out they may book
  note: "",
  tz: "Europe/Brussels"    // the zone his hours are in; follows him abroad
};

/* The zones his hours can be in. Only these, so a typo cannot put every
   call at the wrong hour. */
const CALL_TZS = {
  "Europe/Brussels": "Brussels",
  "Europe/London": "London",
  "America/New_York": "New York",
  "America/Chicago": "Chicago",
  "America/Denver": "Denver",
  "America/Los_Angeles": "Los Angeles"
};
const tzLabel = (tz) => CALL_TZS[tz] || String(tz || "").split("/").pop().replace(/_/g, " ");

/* A zone the visitor's browser reported, kept only if it is one this
   runtime knows, so it can be used to print their time in the mail. */
function guestZone(raw) {
  const tz = String(raw || "").slice(0, 60);
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz)) return "";
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return tz; } catch { return ""; }
}

/* An instant, as the wall date and clock in a zone. */
function wallIn(ms, tz) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(ms));
  const g = (t) => (parts.find((x) => x.type === t) || {}).value || "00";
  return { date: g("year") + "-" + g("month") + "-" + g("day"), time: g("hour") + ":" + g("minute") };
}

// a booking's date and time are in the zone it was booked in
const callStart = (b) => zonedToUtc(b.date, b.time, b.tz || "Europe/Brussels");

/* When the call is for the person who booked it: in their own zone if
   their browser said, else in the zone of his hours. */
function guestWhen(record) {
  const tz = record.guestTz || record.tz || "Europe/Brussels";
  return { ...wallIn(callStart(record), tz), tz, label: tzLabel(tz) };
}

async function callTz(env) {
  return (await readHours(env)).tz;
}

async function readHours(env) {
  const d = await readRecord(env, HOURS_KEY);
  if (!d) return { ...HOURS_DEFAULT };
  return {
      on: !!d.on,
      days: Array.isArray(d.days) && d.days.length ? d.days.map(Number).filter((n) => n >= 0 && n <= 6) : HOURS_DEFAULT.days,
      from: /^\d{1,2}:\d{2}$/.test(d.from) ? d.from : HOURS_DEFAULT.from,
      to: /^\d{1,2}:\d{2}$/.test(d.to) ? d.to : HOURS_DEFAULT.to,
      minutes: Math.min(180, Math.max(10, Number(d.minutes) || HOURS_DEFAULT.minutes)),
      notice: Math.min(336, Math.max(0, Number(d.notice) ?? HOURS_DEFAULT.notice)),
      ahead: Math.min(120, Math.max(1, Number(d.ahead) || HOURS_DEFAULT.ahead)),
    note: String(d.note || ""),
    tz: CALL_TZS[d.tz] ? d.tz : HOURS_DEFAULT.tz
  };
}

const asMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};
const asClock = (mins) =>
  String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");

/* The date in Brussels right now, which is not the date in UTC for two
   hours of every summer evening. */
function todayThere(tz) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date(Date.now()));
}

function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/* Every hour inside the window that is far enough away, on a day he
   works, and not already taken. Capped so a wide window over a long
   horizon cannot produce an answer nobody can use. */
function hoursToSlots(hours, booked) {
  if (!hours.on) return [];

  const start = asMinutes(hours.from);
  const end = asMinutes(hours.to);
  if (end <= start) return [];

  const earliest = Date.now() + hours.notice * 3600000;
  const tz = hours.tz || SHOOT_TZ;
  const first = todayThere(tz);
  const out = [];
  const length = hours.minutes * 60000;
  // every booked call as a span of real time, whatever zone it was booked in
  const taken = booked.map((b) => {
    const a = callStart(b);
    return [a, a + (Number(b.minutes) || hours.minutes) * 60000];
  });

  for (let n = 0; n <= hours.ahead && out.length < 400; n++) {
    const date = addDays(first, n);
    const weekday = new Date(date + "T12:00:00Z").getUTCDay();
    if (!hours.days.includes(weekday)) continue;

    // starts on the hour and the half hour, whatever the call length;
    // a start that would run into a booked call is not offered
    const first30 = Math.ceil(start / HOURS_STEP) * HOURS_STEP;
    for (let m = first30; m + hours.minutes <= end && out.length < 400; m += HOURS_STEP) {
      const time = asClock(m);
      const at = zonedToUtc(date, time, tz);
      if (at < earliest) continue;
      if (taken.some(([a, z]) => at < z && at + length > a)) continue;
      out.push({ date, time });
    }
  }

  return out;
}

/* What is on offer, whichever way he is offering it. Hours win when
   they are switched on, because that is the deliberate act. */
async function offeredNow(env) {
  const hours = await readHours(env);
  if (hours.on) {
    const booked = await readBookings(env);
    return {
      mode: "hours",
      slots: hoursToSlots(hours, booked),
      minutes: hours.minutes,
      note: hours.note
    };
  }
  const fixed = await readSlots(env);
  return { mode: "slots", slots: fixed.slots, minutes: fixed.minutes, note: fixed.note };
}

async function readBookings(env) {
  const out = await readAllRecords(env, "_call/booked/");
  return out.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
}

/* A slot is gone once it is taken or once it is in the past. Nobody
   should be offered yesterday. */
function slotIsOpen(slot, booked) {
  const id = slotId(slot.date, slot.time);
  if (booked.some((b) => b.id === id)) return false;
  return Date.parse(slot.date + "T23:59:59Z") >= Date.now();
}

/* A personal invitation: one name, a few times, its own link.
   The times are per invitation, but a booking is not. Every booking
   lands in one ledger keyed by the date and hour, so the same slot can
   be offered to three people and the first to take it removes it from
   all three links. That is what stops you being double booked. */

const inviteKey = (id) => "_call/invite/" + id + ".json";

const readInviteRecord = (env, id) => readRecord(env, inviteKey(id));

async function readInvite(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const id = String(url.searchParams.get("id") || "");
  if (!TRANSFER_RE.test(id)) return json({ error: "gone" }, 404, cors);

  const invite = await readInviteRecord(env, id);
  if (!invite) return json({ error: "gone" }, 404, cors);

  // already used, so it says so rather than offering times again
  if (invite.booked) {
    return json({
      name: invite.name || "",
      minutes: invite.minutes || 20,
      note: invite.note || "",
      booked: invite.booked,
      slots: []
    }, 200, cors);
  }

  /* An invitation either names a few times or hands them the studio's
     opening hours. Both come back as the same list, so the page that
     draws it does not need to know which it was. */
  if (invite.mode === "hours") {
    const open = await offeredNow(env);
    return json({
      name: invite.name || "",
      mode: "hours",
      minutes: open.minutes,
      note: invite.note || open.note || "",
      booked: null,
      slots: open.slots
    }, 200, cors);
  }

  const taken = await readBookings(env);
  const slots = (invite.slots || [])
    .filter((s) => s && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && slotIsOpen(s, taken))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

  return json({
    name: invite.name || "",
    mode: "slots",
    minutes: invite.minutes || 20,
    note: invite.note || "",
    booked: null,
    slots
  }, 200, cors);
}

async function listInvites(env) {
  const out = await readAllRecords(env, "_call/invite/");
  return out.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
}

/* The main link, counted.

   The personal links are used up: one booking and they are spent. This
   one is not, which is the point of it. Send it to fifty people and
   fifty can book, each taking a different hour out of the same
   calendar until the calendar runs out.

   So the only thing it was missing was knowing whether anybody opened
   it. Counted the same way a partner page counts, which is to say
   after the answer has already gone out. */
const MAIN_KEY = "_call/main.json";

async function readMain(env) {
  const d = await readRecord(env, MAIN_KEY);
  return d
    ? { opens: Number(d.opens) || 0, lastOpen: String(d.lastOpen || "") }
    : { opens: 0, lastOpen: "" };
}

async function noteMainOpen(env) {
  try {
    const main = await readMain(env);
    main.opens += 1;
    main.lastOpen = new Date().toISOString();
    await env.DELIVERIES.put(MAIN_KEY, JSON.stringify(main), {
      httpMetadata: { contentType: "application/json" }
    });
  } catch (err) {
    console.log("could not count a main link open:", String(err));
  }
}

async function openSlots(env, ctx, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  // never in the way of the answer
  if (ctx) ctx.waitUntil(noteMainOpen(env));

  const offered = await offeredNow(env);

  // hours are computed already free; hand picked slots still need the
  // taken and the past filtering out
  if (offered.mode === "hours") {
    return json({ mode: "hours", slots: offered.slots, minutes: offered.minutes, note: offered.note }, 200, cors);
  }

  const booked = await readBookings(env);
  const open = offered.slots
    .filter((s) => s && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && slotIsOpen(s, booked))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

  return json({ mode: "slots", slots: open, minutes: offered.minutes, note: offered.note }, 200, cors);
}

/* Someone who asked to be rung rather than taking an hour. Kept
   beside the bookings because to him they are the same thing: a
   stranger who wants a call, waiting in the agenda. */
const askKey = (id) => "_call/asks/" + id + ".json";

async function readAsks(env) {
  const out = await readAllRecords(env, "_call/asks/");
  // newest first: the one to ring is the one that just came in
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/* A booking found by the secret its reminder carries, rather than by
   its id, which is only a date and an hour. */
async function findBookingByMove(env, token) {
  if (!TRANSFER_RE.test(token)) return null;
  const all = await readBookings(env);
  return all.find((b) => b.move === token) || null;
}

/* What the move link shows: the call they have, and the hours still
   free. No key, because whoever is moving it has none. Their own name
   and time come back; nothing about anybody else does. */
async function readBookingToMove(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const booking = await findBookingByMove(env, String(url.searchParams.get("m") || ""));
  if (!booking) return json({ error: "gone" }, 404, cors);

  let offered, minutes = booking.minutes || 20;
  if (booking.invite) {
    const invite = await readInviteRecord(env, booking.invite);
    if (invite && invite.mode === "hours") {
      const open = await offeredNow(env);
      offered = open.slots;
      minutes = open.minutes;
    } else {
      offered = (invite && invite.slots) || [];
    }
  } else {
    const open = await offeredNow(env);
    offered = open.slots;
    minutes = open.minutes;
  }

  const taken = await readBookings(env);
  const slots = offered
    .filter((s) => s && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && slotIsOpen(s, taken))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

  return json({
    name: booking.name || "",
    minutes,
    booked: { date: booking.date, time: booking.time },
    slots
  }, 200, cors);
}

async function listCalls(request, url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);
  const key = url.searchParams.get("key") || request.headers.get("X-Studio-Key") || "";
  if (!await mayWrite(env, key)) return json({ error: "no" }, 403, cors);

  const { slots, minutes, note } = await readSlots(env);
  const ctz = await callTz(env);
  return json({
    // shown in the zone his hours are in now, wherever each was booked
    booked: (await readBookings(env)).map((b) => ({ ...b, ...wallIn(callStart(b), ctz), bookedIn: b.tz || SHOOT_TZ })),
    tz: ctz,
    asks: await readAsks(env),
    invites: await listInvites(env),
    hours: await readHours(env),
    // the link that never runs out, and how it is doing
    main: await readMain(env),
    slots, minutes, note
  }, 200, cors);
}

async function handleCall(request, env, ctx, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const action = new URL(request.url).pathname.slice("/call/".length);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400, cors);
  }

  /* Booking is open to anyone, which is the point. It cannot mail an
     address of the caller's choosing with anything they wrote, and it
     can only ever take a slot that was deliberately offered. */
  if (action === "book") {
    const date = String(body.date || "");
    const time = String(body.time || "");
    const name = String(body.name || "").trim().slice(0, 60);
    const email = String(body.email || "").trim().slice(0, 120);
    const about = String(body.note || "").trim().slice(0, 500);
    // checked loosely on purpose: people write numbers every possible
    // way, and refusing a real one is worse than storing an odd one
    const rawPhone = String(body.phone || "").trim().slice(0, 30);
    const phone = /^[+(\d][\d\s()./-]{5,}$/.test(rawPhone) ? rawPhone : "";
    const from = String(body.invite || "");
    // which partner sent them, if any. The fee is paid per booking, so
    // this is the number that decides what anybody is owed.
    const ref = partnerIdOk(String(body.ref || "")) ? String(body.ref) : "";

    if (body.website) return json({ ok: true }, 201, cors);
    if (!name) return json({ error: "no name" }, 400, cors);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: "bad email" }, 400, cors);
    // phone unless they chose video; a video call needs no number
    const via = body.via === "video" ? "video" : "phone";
    // a call with no number is not a call anybody can make
    if (via === "phone" && !phone) return json({ error: "bad phone" }, 400, cors);

    // a personal link offers its own times; the open page offers the
    // shared ones. Either way the slot must still be free for everyone.
    let offered, minutes, invite = null;
    if (from) {
      if (!TRANSFER_RE.test(from)) return json({ error: "gone" }, 404, cors);
      invite = await readInviteRecord(env, from);
      if (!invite) return json({ error: "gone" }, 404, cors);
      if (invite.booked) return json({ error: "that link has already been used" }, 409, cors);
      if (invite.mode === "hours") {
        // their link offers the studio's hours rather than a few times
        const open = await offeredNow(env);
        offered = open.slots;
        minutes = open.minutes;
      } else {
        offered = invite.slots || [];
        minutes = invite.minutes || 20;
      }
    } else {
      const shared = await offeredNow(env);
      offered = shared.slots;
      minutes = shared.minutes;
    }

    const booked = await readBookings(env);
    const slot = offered.find((s) => s.date === date && s.time === time);
    if (!slot || !slotIsOpen(slot, booked)) {
      return json({ error: "that time has just gone, pick another" }, 409, cors);
    }

    const code = await liveCode(env, body.code);
    const reels = cleanReels(body.reels, code);

    const record = {
      id: slotId(date, time),
      date, time, name, email, phone, note: about,
      minutes,
      via,
      // the zone his hours were in when they booked, and theirs
      tz: await callTz(env),
      guestTz: guestZone(body.guestTz),
      invite: from || "",
      ref,
      code,
      reels,
      /* A secret of its own, so the reminder can offer to move it.
         The id above is the date and the hour, which anybody could
         guess, and a move link built on that would let a stranger
         shift somebody else's call by typing a date. */
      move: newTransferId(),
      at: new Date().toISOString()
    };

    await env.DELIVERIES.put(bookingKey(record.id), JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" }
    });

    if (invite) {
      invite.booked = { date, time, at: record.at, name, email };
      await env.DELIVERIES.put(inviteKey(from), JSON.stringify(invite), {
        httpMetadata: { contentType: "application/json" }
      });
    }

    // the Meet link first, so the confirmation can carry it
    ctx.waitUntil(addMeet(env, record).then(() => confirmCall(env, record)));
    ctx.waitUntil(rememberPerson(env, record, record.reels ? "reels" : record.invite ? "invite" : "call"));
    return json({ ok: true }, 201, cors);
  }

  /* Moving a call they already have, from the link in the reminder.

     Open to anyone holding the secret, because the person moving it
     has no key and never will. Everything else is the same as booking:
     the hour has to be one that was actually offered and is still
     free, and the old one is given back in the same step so he is
     never held against two. */
  if (action === "move") {
    const booking = await findBookingByMove(env, String(body.m || ""));
    if (!booking) return json({ error: "gone" }, 404, cors);

    const date = String(body.date || "");
    const time = String(body.time || "");
    if (date === booking.date && time === booking.time) {
      return json({ error: "that is the time you already have" }, 409, cors);
    }

    // whatever they were offered in the first place, still free now
    let offered;
    if (booking.invite) {
      const invite = await readInviteRecord(env, booking.invite);
      offered = invite && invite.mode === "hours"
        ? (await offeredNow(env)).slots
        : (invite && invite.slots) || [];
    } else {
      offered = (await offeredNow(env)).slots;
    }

    const taken = await readBookings(env);
    const slot = offered.find((s) => s.date === date && s.time === time);
    if (!slot || !slotIsOpen(slot, taken)) {
      return json({ error: "that time has just gone, pick another" }, 409, cors);
    }

    const moved = {
      ...booking,
      id: slotId(date, time),
      date, time,
      tz: await callTz(env),
      movedFrom: booking.date + " " + booking.time,
      // a moved call has not been reminded about its new day yet
      reminded: false
    };

    await env.DELIVERIES.put(bookingKey(moved.id), JSON.stringify(moved), {
      httpMetadata: { contentType: "application/json" }
    });
    // only once the new one is safely written
    await env.DELIVERIES.delete(bookingKey(booking.id));

    if (booking.invite) {
      const invite = await readInviteRecord(env, booking.invite);
      if (invite) {
        invite.booked = { date, time, at: new Date().toISOString(), name: moved.name, email: moved.email };
        await env.DELIVERIES.put(inviteKey(booking.invite), JSON.stringify(invite), {
          httpMetadata: { contentType: "application/json" }
        });
      }
    }

    // same Meet link, new time on his calendar
    ctx.waitUntil(moveMeet(env, moved).then(() => confirmCall(env, moved, booking)));
    return json({ ok: true }, 200, cors);
  }

  /* Somebody who would rather not pick an hour out of a list. They
     leave a number and get rung back. It takes no slot, so it can
     never collide with a booking, and like booking it cannot be made
     to mail an address of the caller's choosing. */
  if (action === "back") {
    const name = String(body.name || "").trim().slice(0, 60);
    const email = String(body.email || "").trim().slice(0, 120);
    const about = String(body.note || "").trim().slice(0, 500);
    const rawPhone = String(body.phone || "").trim().slice(0, 30);
    const phone = /^[+(\d][\d\s()./-]{5,}$/.test(rawPhone) ? rawPhone : "";
    const ref = partnerIdOk(String(body.ref || "")) ? String(body.ref) : "";

    if (body.website) return json({ ok: true }, 201, cors);
    if (!name) return json({ error: "no name" }, 400, cors);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: "bad email" }, 400, cors);
    if (!phone) return json({ error: "bad phone" }, 400, cors);

    const code = await liveCode(env, body.code);
    const reels = cleanReels(body.reels, code);

    const record = {
      id: newTransferId(),
      name, email, phone, note: about, ref, code, reels,
      done: false,
      at: new Date().toISOString()
    };

    await env.DELIVERIES.put(askKey(record.id), JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" }
    });

    ctx.waitUntil(confirmAsk(env, record));
    ctx.waitUntil(rememberPerson(env, record, record.reels ? "reels" : "callback"));
    return json({ ok: true }, 201, cors);
  }

  // everything below changes what is offered, so it needs the key.
  // Missing and wrong answer differently, the same as every other
  // guarded route here.
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  if (action === "offer") {
    const slots = (Array.isArray(body.slots) ? body.slots : [])
      .filter((s) => s && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && /^\d{1,2}:\d{2}$/.test(s.time))
      .slice(0, 40)
      .map((s) => ({ date: s.date, time: s.time }));

    await env.DELIVERIES.put(SLOTS_KEY, JSON.stringify({
      slots,
      minutes: Math.min(180, Math.max(10, Number(body.minutes) || 20)),
      note: String(body.note || "").slice(0, 300)
    }), { httpMetadata: { contentType: "application/json" } });

    return json({ ok: true, slots: slots.length }, 200, cors);
  }

  /* Setting the hours he is willing to be rung between. Switching them
     on is what makes them win over any hand picked times, so the
     dashboard only ever has to change one thing. */
  if (action === "hours") {
    const hours = {
      on: !!body.on,
      days: Array.isArray(body.days) ? body.days.map(Number).filter((n) => n >= 0 && n <= 6) : HOURS_DEFAULT.days,
      from: /^\d{1,2}:\d{2}$/.test(body.from) ? body.from : HOURS_DEFAULT.from,
      to: /^\d{1,2}:\d{2}$/.test(body.to) ? body.to : HOURS_DEFAULT.to,
      minutes: Math.min(180, Math.max(10, Number(body.minutes) || HOURS_DEFAULT.minutes)),
      notice: Math.min(336, Math.max(0, Number(body.notice) ?? HOURS_DEFAULT.notice)),
      ahead: Math.min(120, Math.max(1, Number(body.ahead) || HOURS_DEFAULT.ahead)),
      note: String(body.note || "").slice(0, 300),
      tz: CALL_TZS[body.tz] ? body.tz : HOURS_DEFAULT.tz
    };

    if (!hours.days.length) return json({ error: "pick at least one day" }, 400, cors);
    if (asMinutes(hours.to) - asMinutes(hours.from) < hours.minutes) {
      return json({ error: "that window is shorter than one call" }, 400, cors);
    }

    await env.DELIVERIES.put(HOURS_KEY, JSON.stringify(hours), {
      httpMetadata: { contentType: "application/json" }
    });

    const booked = await readBookings(env);
    return json({ ok: true, open: hoursToSlots(hours, booked).length }, 200, cors);
  }

  if (action === "invite") {
    // an invitation can hand them the opening hours instead of naming
    // times, in which case it carries no times of its own
    const useHours = body.mode === "hours";

    const slots = (Array.isArray(body.slots) ? body.slots : [])
      .filter((s) => s && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && /^\d{1,2}:\d{2}$/.test(s.time))
      .slice(0, 6)
      .map((s) => ({ date: s.date, time: s.time }));

    if (!useHours && !slots.length) return json({ error: "give it at least one time" }, 400, cors);

    if (useHours) {
      const hours = await readHours(env);
      if (!hours.on) return json({ error: "switch your hours on first" }, 400, cors);
    }

    const id = newTransferId();
    const invite = {
      id,
      name: String(body.name || "").trim().slice(0, 60),
      note: String(body.note || "").trim().slice(0, 300),
      mode: useHours ? "hours" : "slots",
      minutes: Math.min(180, Math.max(10, Number(body.minutes) || 20)),
      slots: useHours ? [] : slots,
      booked: null,
      at: new Date().toISOString()
    };

    await env.DELIVERIES.put(inviteKey(id), JSON.stringify(invite), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true, id }, 201, cors);
  }

  /* Sending the invitation rather than copying it into something else.
     The address is his to type, so this cannot be used to mail a
     stranger, and what it says is ours: only the times and the link. */
  if (action === "send") {
    const id = String(body.id || "");
    if (!TRANSFER_RE.test(id)) return json({ error: "unknown link" }, 400, cors);

    const invite = await readInviteRecord(env, id);
    if (!invite) return json({ error: "gone" }, 404, cors);
    if (invite.booked) return json({ error: "that link has already been used" }, 409, cors);

    if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
      return json({ error: "mail is not configured on this worker" }, 503, cors);
    }

    const to = String(body.to || "").trim().slice(0, 120);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return json({ error: "bad email" }, 400, cors);

    /* Only times still free go in the mail. An hours invitation has no
       times of its own, and listing four hundred of them would be
       absurd, so it is checked for having any at all and the mail
       describes the window instead. */
    let open;
    if (invite.mode === "hours") {
      open = (await offeredNow(env)).slots;
    } else {
      const taken = await readBookings(env);
      open = (invite.slots || []).filter((s) => slotIsOpen(s, taken));
    }
    if (!open.length) return json({ error: "every time on that link has gone" }, 409, cors);

    const sent = await mailInvite(env, { to, id, invite, slots: open });
    if (!sent) return json({ error: "the mail service refused it" }, 502, cors);

    invite.sent = (invite.sent || []).filter((s) => s.to !== to);
    invite.sent.push({ to, at: new Date().toISOString() });
    await env.DELIVERIES.put(inviteKey(id), JSON.stringify(invite), {
      httpMetadata: { contentType: "application/json" }
    });

    return json({ ok: true, sent: open.length }, 200, cors);
  }

  if (action === "uninvite") {
    const id = String(body.id || "");
    if (!TRANSFER_RE.test(id)) return json({ error: "unknown link" }, 400, cors);
    await env.DELIVERIES.delete(inviteKey(id));
    return json({ ok: true }, 200, cors);
  }

  if (action === "called") {
    const id = String(body.id || "");
    if (!TRANSFER_RE.test(id)) return json({ error: "unknown request" }, 400, cors);
    const object = await env.DELIVERIES.get(askKey(id));
    if (!object) return json({ error: "unknown request" }, 404, cors);
    const record = await object.json();
    record.done = body.done !== false;
    await env.DELIVERIES.put(askKey(id), JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true, done: record.done }, 200, cors);
  }

  /* A reels booking that became a client, so the confirm screen and the
     agenda both know, and the same booking can never make two portals. */
  if (action === "made") {
    const kind = String(body.kind || "");
    const id = String(body.id || "");
    const slug = String(body.slug || "").toLowerCase();
    if (!CLIENT_RE.test(slug)) return json({ error: "unknown client" }, 400, cors);

    let key;
    if (kind === "ask" && TRANSFER_RE.test(id)) key = askKey(id);
    else if (kind === "book" && /^[0-9-]{6,20}$/.test(id)) key = bookingKey(id);
    else return json({ error: "unknown booking" }, 400, cors);

    const object = await env.DELIVERIES.get(key);
    if (!object) return json({ error: "unknown booking" }, 404, cors);
    const record = await object.json();
    record.client = slug;
    record.madeAt = new Date().toISOString();
    if (kind === "ask") record.done = true;
    await env.DELIVERIES.put(key, JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true }, 200, cors);
  }

  if (action === "forget") {
    const id = String(body.id || "");
    if (!TRANSFER_RE.test(id)) return json({ error: "unknown request" }, 400, cors);
    await env.DELIVERIES.delete(askKey(id));
    return json({ ok: true }, 200, cors);
  }

  if (action === "cancel") {
    const id = String(body.id || "");
    if (!/^[0-9-]{6,20}$/.test(id)) return json({ error: "unknown booking" }, 400, cors);

    // free the personal link too, or its slot is gone and it can never
    // be used again
    const gone = await env.DELIVERIES.get(bookingKey(id));
    if (gone) {
      try {
        const record = await gone.json();
        if (record.invite) {
          const invite = await readInviteRecord(env, record.invite);
          if (invite) {
            invite.booked = null;
            await env.DELIVERIES.put(inviteKey(record.invite), JSON.stringify(invite), {
              httpMetadata: { contentType: "application/json" }
            });
          }
        }
        if (record.zoom) ctx.waitUntil(dropMeet(env, record));
      } catch { /* the booking still goes */ }
    }

    await env.DELIVERIES.delete(bookingKey(id));
    return json({ ok: true }, 200, cors);
  }

  return json({ error: "unknown action" }, 404, cors);
}

/* They get a confirmation with a calendar invitation, the same as a
   client whose shoot is confirmed. He gets a Telegram. */
async function confirmCall(env, record, movedFrom) {
  await telegram(env, [
    movedFrom ? "<b>Call moved</b>" : "<b>Call booked</b>",
    movedFrom ? "was " + esc(prettyDate(movedFrom.date)) + " at " + esc(movedFrom.time) : "",
    "",
    // the character itself, not an entity: Telegram only understands
    // &lt; &gt; and &amp;, so anything else arrives as literal text
    esc(record.name) + " · " + esc(record.email),
    record.phone ? "<b>" + esc(record.phone) + "</b>" : "",
    record.via === "video"
      ? (record.meet ? "Video call: " + esc(record.meet) : "<b>Video call, but no video link is set.</b> Send them one by hand, and add yours in Admin, Agenda.")
      : "",
    record.ref ? "Sent by a partner" : "",
    reelsLine(record),
    codeLine(record),
    esc(prettyDate(record.date)) + " at " + esc(record.time) + " " + esc(tzLabel(record.tz || SHOOT_TZ)),
    theirTimeLine(record),
    record.note ? "\n" + esc(record.note) : ""
  ].filter(Boolean).join("\n"), movedFrom ? null : confirmButton("book", record));

  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return;

  const first = record.name.split(/\s+/)[0];
  const g = guestWhen(record);
  const subject = (movedFrom ? "Moved: " : "Booked: ") + prettyDate(g.date) + " at " + g.time;

  const video = record.via === "video";
  const ics = buildIcs({
    slug: "call",
    date: record.date,
    time: record.time,
    location: video ? (record.meet || "Video call") : "",
    focus: video && record.meet ? "Join: " + record.meet : "A call with Noir au Noir",
    stamp: Date.now(),
    minutes: record.minutes || 20,
    summary: "Call with Noir au Noir",
    tz: record.tz
  });

  const html = mailHtml({
    headline: movedFrom ? "Moved" : "We are on",
    lead: (first ? esc(first) + ", that" : "That") +
      " time is yours. The invitation is attached so it goes straight into your calendar." +
      (movedFrom ? " The old one is cancelled." : ""),
    detail: {
      label: "The call",
      big: prettyDate(g.date) + ", " + g.time,
      // saying who rings whom, or both sides sit waiting for the other
      // plain text, not markup: this whole line is escaped downstream,
      // so an entity here arrives on the page as its own source
      sub: record.minutes + " minutes, " + g.label + " time" + callHow(record)
    },
    quote: "",
    action: video && record.meet
      ? { text: "Join the call", url: record.meet }
      : { text: "See the work", url: "https://noiraunoir.com/demo/" },
    foot: "If something comes up, just reply to this and we will find another time."
  });

  const text = [subject + " (" + g.label + " time)", "",
    record.minutes + " minutes.",
    callHowText(record),
    "", "Reply to this if you need to move it.", "Noir au Noir"].filter(Boolean).join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [record.email],
        reply_to: REPLY_TO,
        subject, html, text,
        attachments: [{ filename: "call.ics", content: btoa(unescape(encodeURIComponent(ics))) }]
      })
    });
    if (!res.ok) console.log("call confirmation failed:", res.status, await res.text());
  } catch (err) {
    console.log("call confirmation error:", String(err));
  }
}

/* He gets the number straight away, because this one is only useful
   while it is fresh. They get a short note so the page does not just
   swallow their details in silence. */
async function confirmAsk(env, record) {
  await telegram(env, [
    "<b>Asked for a call</b>",
    "",
    // the character itself, never an entity: Telegram understands only
    // &lt; &gt; and &amp; and prints the rest as source
    esc(record.name) + " · " + esc(record.email),
    "<b>" + esc(record.phone) + "</b>",
    record.ref ? "Sent by " + esc(record.ref) : "",
    reelsLine(record),
    codeLine(record),
    record.note ? "\n" + esc(record.note) : ""
  ].filter(Boolean).join("\n"), confirmButton("ask", record));

  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return;

  const first = record.name.split(/\s+/)[0];
  const subject = "We will call you";

  const html = mailHtml({
    headline: "We will call you",
    lead: (first ? esc(first) + ", we" : "We") +
      " have your number and will ring within one working day. Twenty minutes, and there is nothing to prepare.",
    detail: {
      label: "The number we will ring",
      big: record.phone,
      sub: "If that is the wrong one, reply to this and say so"
    },
    quote: "",
    action: { text: "See the work", url: "https://noiraunoir.com/demo/" },
    foot: "If you would rather pick the hour yourself, reply and we will send you times."
  });

  const text = [subject, "",
    "We have your number and will ring within one working day.",
    "The number we have is " + record.phone + ".",
    "", "Reply to this if that is wrong.", "Noir au Noir"].join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [record.email],
        reply_to: REPLY_TO,
        subject, html, text
      })
    });
    if (!res.ok) console.log("call back note failed:", res.status, await res.text());
  } catch (err) {
    console.log("call back note error:", String(err));
  }
}

/* The invitation itself, in an email. The times are listed in the body
   because a link that says nothing is a link nobody opens, and the
   button carries the same three hours behind it. */
async function mailInvite(env, { to, id, invite, slots }) {
  const link = "https://noiraunoir.com/call/#" + id;
  const first = String(invite.name || "").split(/\s+/)[0];
  const minutes = invite.minutes || 20;
  const subject = first ? first + ", pick a time" : "Pick a time";

  /* A few named times are listed in full, because seeing them is what
     makes somebody act. A whole window of opening hours is described
     instead: nobody reads four hundred lines. */
  const asHours = invite.mode === "hours";
  const days = [...new Set(slots.map((s) => s.date))];
  const when = asHours
    ? esc(days.length + (days.length === 1 ? " day" : " days") + " to choose from, starting " +
          prettyDate(days[0]))
    : slots.map((s) => esc(prettyDate(s.date) + " at " + s.time)).join("<br>");

  const html = mailHtml({
    headline: subject,
    lead: (invite.note ? esc(invite.note) + " " : "") +
      (asHours
        ? "Open the link, pick whichever day and hour suits you, and it is booked. Nothing to prepare."
        : "Whichever of these suits you, tap it and it is booked. Nothing to prepare."),
    detail: {
      label: asHours ? "When we are free" : slots.length === 1 ? "The time on offer" : "Times on offer",
      big: minutes + " minutes",
      // already markup, so it is passed through rather than escaped
      subHtml: when
    },
    quote: "",
    action: { text: "Pick a time", url: link },
    foot: "If none of them work, reply to this and say when does."
  });

  /* Built without a filter on purpose. Dropping empty strings takes
     the blank lines with them, and the plain text version arrives as
     one unbroken block. */
  const text = [
    subject,
    "",
    ...(invite.note ? [invite.note, ""] : []),
    minutes + " minutes.",
    "",
    ...(asHours
      ? [days.length + (days.length === 1 ? " day" : " days") + " to choose from, starting " + prettyDate(days[0])]
      : slots.map((s) => prettyDate(s.date) + " at " + s.time)),
    "",
    link,
    "",
    "If none of them work, reply and say when does.",
    "Noir au Noir"
  ].join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [to],
        reply_to: REPLY_TO,
        subject, html, text
      })
    });
    if (!res.ok) console.log("invite mail failed:", res.status, await res.text());
    else console.log("invite mail sent for " + id);
    return res.ok;
  } catch (err) {
    console.log("invite mail error:", String(err));
    return false;
  }
}

/* ============ SENDING FILES TO ANYONE ============ */
/* A transfer: make a link, put files behind it, send it to whoever.
   Not tied to a client and not tied to a portal. The difference from
   the services that do this is that the link is yours, it does not
   expire in seven days unless you say so, and you can kill it.

   Everything lives under _t/<id>/ in the same bucket. A client folder
   can never collide with it, because a client name has to start with a
   letter or a digit and this starts with an underscore. */

const TRANSFER_RE = /^[A-Za-z0-9_-]{10,24}$/;
const TRANSFER_PREFIX = "_t/";

const metaKey = (id) => TRANSFER_PREFIX + id + "/meta.json";
const transferFileKey = (id, name) => TRANSFER_PREFIX + id + "/files/" + name;

function newTransferId() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const readMeta = (env, id) => readRecord(env, metaKey(id));

function transferIsGone(meta) {
  if (!meta) return true;
  if (!meta.expires) return false;
  // an expiry is a date, so it dies at the end of that day
  return Date.now() > Date.parse(meta.expires + "T23:59:59Z");
}

/* Everything that changes a transfer, behind the studio key. */
async function handleTransfer(request, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const url = new URL(request.url);
  const action = url.pathname.slice("/transfer/".length);
  const key = request.headers.get("X-Studio-Key") || "";

  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  if (action === "new") {
    const id = newTransferId();
    const meta = {
      id,
      title: "",
      note: "",
      created: new Date().toISOString(),
      expires: ""
    };
    await env.DELIVERIES.put(metaKey(id), JSON.stringify(meta), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true, id }, 201, cors);
  }

  const id = String(url.searchParams.get("id") || "");
  if (!TRANSFER_RE.test(id)) return json({ error: "unknown link" }, 400, cors);

  if (action === "meta") {
    const meta = await readMeta(env, id);
    if (!meta) return json({ error: "unknown link" }, 404, cors);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "invalid JSON" }, 400, cors);
    }

    meta.title = String(body.title || "").slice(0, 80);
    meta.note = String(body.note || "").slice(0, 500);
    meta.expires = /^\d{4}-\d{2}-\d{2}$/.test(String(body.expires || "")) ? body.expires : "";

    await env.DELIVERIES.put(metaKey(id), JSON.stringify(meta), {
      httpMetadata: { contentType: "application/json" }
    });
    return json({ ok: true }, 200, cors);
  }

  if (action === "upload") {
    const meta = await readMeta(env, id);
    if (!meta) return json({ error: "unknown link" }, 404, cors);

    const name = safeName(url.searchParams.get("name"));
    if (!name) return json({ error: "that file name cannot be used" }, 400, cors);

    const step = url.searchParams.get("step");
    if (step) {
      return inParts(step, request, url, env, cors, transferFileKey(id, name),
        request.headers.get("X-File-Type") || "application/octet-stream");
    }

    const size = statedSize(request);
    if (size < 0) return json({ error: NO_SIZE }, 411, cors);
    if (size > MAX_UPLOAD) {
      return json({ error: "that file is over 95MB, which is more than one upload can carry. Reload the page so it sends it in parts." }, 413, cors);
    }

    await env.DELIVERIES.put(transferFileKey(id, name), request.body, {
      httpMetadata: { contentType: request.headers.get("X-File-Type") || "application/octet-stream" }
    });
    return json({ ok: true, name }, 201, cors);
  }

  /* Mails the link to whoever should have it. Same rule as every other
     route that writes to an address the caller supplies: the key was
     already checked above. */
  if (action === "send") {
    const meta = await readMeta(env, id);
    if (transferIsGone(meta)) return json({ error: "gone" }, 404, cors);
    if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
      return json({ error: "mail is not configured on this worker" }, 503, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "invalid JSON" }, 400, cors);
    }

    const to = String(body.to || "").trim().slice(0, 120);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return json({ error: "bad email" }, 400, cors);

    const listed = await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX + id + "/files/", limit: 500 });
    if (!listed.objects.length) return json({ error: "there are no files behind that link yet" }, 400, cors);

    const sent = await mailTransfer(env, {
      to, id, meta,
      count: listed.objects.length,
      size: listed.objects.reduce((t, o) => t + o.size, 0)
    });
    if (!sent) return json({ error: "the mail service refused it" }, 502, cors);

    // remembered, so the dashboard can say who already has it
    meta.sent = (meta.sent || []).filter((s) => s.to !== to);
    meta.sent.push({ to, at: new Date().toISOString() });
    await env.DELIVERIES.put(metaKey(id), JSON.stringify(meta), {
      httpMetadata: { contentType: "application/json" }
    });

    return json({ ok: true }, 200, cors);
  }

  /* Killing a link really deletes the files. A transfer nobody can
     reach but that still costs storage is the worst of both. */
  if (action === "kill") {
    const listed = await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX + id + "/", limit: 1000 });
    for (const object of listed.objects) await env.DELIVERIES.delete(object.key);
    return json({ ok: true, removed: listed.objects.length }, 200, cors);
  }

  if (action === "remove") {
    const name = safeName(url.searchParams.get("name"));
    if (!name) return json({ error: "unknown file" }, 400, cors);
    await env.DELIVERIES.delete(transferFileKey(id, name));
    return json({ ok: true }, 200, cors);
  }

  return json({ error: "unknown action" }, 404, cors);
}

async function sweepExpiredTransfers(env) {
  if (!env.DELIVERIES) return;
  try {
    const listed = await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX, limit: 1000 });
    const ids = [...new Set(listed.objects.map((o) => o.key.split("/")[1]))];

    let removed = 0;
    for (const id of ids) {
      const meta = await readMeta(env, id);
      if (!meta || !meta.expires || !transferIsGone(meta)) continue;
      for (const o of listed.objects.filter((x) => x.key.startsWith(TRANSFER_PREFIX + id + "/"))) {
        await env.DELIVERIES.delete(o.key);
        removed++;
      }
    }
    if (removed) console.log("swept " + removed + " expired transfer objects");
  } catch (err) {
    console.log("could not sweep transfers:", String(err));
  }
}

/* The mail that carries a link. Built from the same shell as every
   other studio mail, so a transfer looks like it came from the same
   place as everything else. */
async function mailTransfer(env, { to, id, meta, count, size }) {
  const link = "https://noiraunoir.com/t/#" + id;
  const title = meta.title || "Files for you";
  const mb = size / (1024 * 1024);
  const readable = mb >= 1 ? mb.toFixed(1) + " MB" : Math.max(1, Math.round(size / 1024)) + " KB";

  const html = mailHtml({
    headline: title,
    lead: meta.note
      ? esc(meta.note)
      : "There are files waiting for you. The link below opens them, and it does not expire in a week.",
    detail: {
      label: "Waiting for you",
      big: count + (count === 1 ? " file" : " files"),
      sub: readable
    },
    quote: "",
    action: { text: count === 1 ? "Open the file" : "Open the files", url: link },
    foot: meta.expires
      ? "This link works until " + esc(meta.expires) + "."
      : "The link stays open. Ask any time if you need it again."
  });

  const text = [
    title, "",
    meta.note || "There are files waiting for you.",
    count + (count === 1 ? " file" : " files") + ", " + readable, "",
    link, "",
    meta.expires ? "This link works until " + meta.expires + "." : "",
    "Noir au Noir"
  ].filter(Boolean).join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [to],
        reply_to: REPLY_TO,
        subject: title,
        html,
        text
      })
    });
    if (!res.ok) console.log("transfer mail failed:", res.status, await res.text());
    else console.log("transfer mail sent for " + id);
    return res.ok;
  } catch (err) {
    console.log("transfer mail error:", String(err));
    return false;
  }
}

/* Notes that a file was actually fetched, so "did they get it" stops
   being a question you have to ask them.

   Counted when the file starts being sent, not when it finishes, since
   nothing tells us about the finish. A cancelled download still counts,
   which is the honest limit of doing this without a tracker. */
async function noteDownload(env, id, name, request) {
  try {
    const meta = await readMeta(env, id);
    if (!meta) return;

    if (!meta.downloads || typeof meta.downloads !== "object") meta.downloads = {};
    const before = meta.downloads[name] || { count: 0, last: "" };
    const now = new Date();
    meta.downloads[name] = { count: before.count + 1, last: now.toISOString() };

    /* And a Telegram message, so "did they get it" answers itself.
       "Download all" fetches the files one after another, so every
       file within ten minutes of the last one goes into the same
       message, edited in place, rather than seven pings. */
    const ping = meta.ping && typeof meta.ping === "object" ? meta.ping : null;
    const fresh = ping && ping.msg && (now - Date.parse(ping.last || 0)) < 10 * 60 * 1000;
    const names = fresh ? [...new Set([...(ping.names || []), name])] : [name];
    let total = 0;
    try {
      total = (await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX + id + "/files/", limit: 500 })).objects.length;
    } catch { /* the message just leaves the total out */ }

    const cf = (request && request.cf) || {};
    const device = request ? describeDevice(request.headers.get("User-Agent") || "") : "";
    const place = [cf.city, cf.country].filter(Boolean).join(", ");
    const ip = request ? request.headers.get("CF-Connecting-IP") || "" : "";
    const when = now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Brussels" });
    const text = [
      "<b>Downloaded: " + esc(meta.title || "a file link") + "</b>",
      names.length + (total ? " of " + total : "") + " file" + (names.length === 1 && !total ? "" : "s") +
        (total && names.length >= total ? ", all of them" : "") + ", last at " + when,
      "",
      names.slice(0, 30).map((n) => "• " + esc(n)).join("\n") + (names.length > 30 ? "\n• and " + (names.length - 30) + " more" : ""),
      "",
      [
        [device, place].filter(Boolean).map(esc).join(" · "),
        ip ? "IP " + esc(ip) : "",
        "https://noiraunoir.com/t/#" + id
      ].filter(Boolean).join("\n")
    ].join("\n");

    let msg = fresh ? ping.msg : 0;
    if (msg) {
      if (!await telegramEdit(env, msg, text)) msg = 0;
    }
    if (!msg) msg = await telegramSend(env, text);
    meta.ping = msg ? { msg, last: now.toISOString(), names } : null;

    await env.DELIVERIES.put(metaKey(id), JSON.stringify(meta), {
      httpMetadata: { contentType: "application/json" }
    });
  } catch (err) {
    console.log("could not note a download:", String(err));
  }
}

/* Like telegram(), but hands back the message id, so a message can be
   updated later instead of followed by another one. */
async function telegramSend(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 0;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "HTML", disable_web_page_preview: true })
    });
    if (!res.ok) { console.log("telegram failed:", res.status, await res.text()); return 0; }
    const data = await res.json();
    return (data.result && data.result.message_id) || 0;
  } catch (err) {
    console.log("telegram error:", String(err));
    return 0;
  }
}

async function telegramEdit(env, messageId, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, text, parse_mode: "HTML", disable_web_page_preview: true })
    });
    // "message is not modified" is a success: it already says this
    if (res.ok) return true;
    const body = await res.text();
    if (/not modified/i.test(body)) return true;
    console.log("telegram edit failed:", res.status, body);
    return false;
  } catch (err) {
    console.log("telegram edit error:", String(err));
    return false;
  }
}

/* What the person holding the link sees. No key, by design: the link
   is the permission. */
async function readTransfer(url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const id = String(url.searchParams.get("id") || "");
  if (!TRANSFER_RE.test(id)) return json({ error: "gone" }, 404, cors);

  const meta = await readMeta(env, id);
  // a killed link and a link that never existed answer identically, so
  // nothing can be learned by trying
  if (transferIsGone(meta)) return json({ error: "gone" }, 404, cors);

  const listed = await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX + id + "/files/", limit: 500 });
  const taken = meta.downloads || {};
  const files = listed.objects.map((o) => {
    const name = o.key.split("/").pop();
    return { name, size: o.size, downloaded: !!taken[name] };
  }).sort((a, b) => a.name.localeCompare(b.name));

  return json({
    title: meta.title || "",
    note: meta.note || "",
    expires: meta.expires || "",
    files
  }, 200, cors);
}

async function serveTransferFile(url, env, ctx, request) {
  if (!env.DELIVERIES) return new Response("storage is not connected", { status: 503 });

  const id = String(url.searchParams.get("id") || "");
  const name = safeName(url.searchParams.get("name"));
  if (!TRANSFER_RE.test(id) || !name) return new Response("gone", { status: 404 });

  // the expiry is checked on every file, not only on the page, or a
  // saved direct link would outlive the transfer
  if (transferIsGone(await readMeta(env, id))) return new Response("gone", { status: 404 });

  const object = await env.DELIVERIES.get(transferFileKey(id, name));
  if (!object) return new Response("not found", { status: 404 });

  // noted after the reply is on its way, so nobody waits on bookkeeping.
  // Not his own: the page adds me=1 when the studio key is in that browser.
  if (ctx && request && request.method === "GET" && url.searchParams.get("me") !== "1") ctx.waitUntil(noteDownload(env, id, name, request));

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Content-Disposition", 'attachment; filename="' + name.replace(/"/g, "") + '"');
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(object.body, { headers });
}

/* The list for the dashboard, so old links can be found and killed. */
async function listTransfers(request, url, env, cors) {
  if (!env.DELIVERIES) return json({ error: "storage is not connected" }, 503, cors);

  const key = url.searchParams.get("key") || request.headers.get("X-Studio-Key") || "";
  if (!await mayWrite(env, key)) return json({ error: "no" }, 403, cors);

  const listed = await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX, limit: 1000 });
  const ids = [...new Set(listed.objects.map((o) => o.key.split("/")[1]))];

  const transfers = [];
  for (const id of ids) {
    const meta = await readMeta(env, id);
    if (!meta) continue;
    const files = listed.objects.filter((o) => o.key.startsWith(TRANSFER_PREFIX + id + "/files/"));
    const taken = meta.downloads || {};
    const names = files.map((o) => o.key.split("/").pop());
    const got = names.filter((n) => taken[n]);
    const last = got.map((n) => taken[n].last).sort().pop() || "";

    transfers.push({
      id,
      title: meta.title || "",
      created: meta.created || "",
      expires: meta.expires || "",
      expired: transferIsGone(meta),
      files: files.length,
      size: files.reduce((t, o) => t + o.size, 0),
      downloaded: got.length,
      lastDownload: last,
      sent: meta.sent || []
    });
  }

  transfers.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  return json({ transfers }, 200, cors);
}

/* ============ THE SHOOT, IN THEIR CALENDAR ============ */
/* A date on a webpage is a date people forget. A calendar entry is not.
   When a picked date is confirmed, the client gets one.

   The whole thing turns on the time being right, and a shoot at 19:00
   in Gent is 17:00 UTC in summer and 18:00 in winter. Getting that
   wrong puts a client at a shoot an hour early once a year, so the
   conversion is done properly against the real zone rather than by
   assuming an offset. */

const SHOOT_TZ = "Europe/Brussels";
const SHOOT_HOURS = 3;

function zoneOffsetMinutes(ts, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(new Date(ts));

  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const hour = p.hour === "24" ? 0 : Number(p.hour);
  const asIfUtc = Date.UTC(+p.year, +p.month - 1, +p.day, hour, +p.minute, +p.second);
  return (asIfUtc - ts) / 60000;
}

/* Wall clock time in a zone to a real instant. Two passes, because the
   offset depends on the instant you are trying to find. */
function zonedToUtc(date, time, tz) {
  const [y, m, d] = String(date).split("-").map(Number);
  const [hh, mm] = String(time || "09:00").split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh || 0, mm || 0);
  let ts = wall - zoneOffsetMinutes(wall, tz) * 60000;
  ts = wall - zoneOffsetMinutes(ts, tz) * 60000;
  return ts;
}

function icsStamp(ts) {
  return new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/* Folded at 75 octets, because strict calendar clients reject longer
   lines outright and Outlook is one of them. */
function icsFold(line) {
  const out = [];
  let rest = line;
  while (rest.length > 73) {
    out.push(out.length ? " " + rest.slice(0, 72) : rest.slice(0, 73));
    rest = rest.slice(out.length === 1 ? 73 : 72);
  }
  out.push(out.length ? " " + rest : rest);
  return out.join("\r\n");
}

function icsEscape(s) {
  return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;")
    .replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

function buildIcs({ slug, date, time, location, focus, stamp, minutes, summary, tz }) {
  const start = zonedToUtc(date, time, tz || SHOOT_TZ);
  // a call lasts its minutes; a shoot the usual hours
  const end = start + (minutes ? minutes * 60000 : SHOOT_HOURS * 3600000);

  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Noir au Noir//Shoot//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    "UID:shoot-" + slug + "-" + String(date).replace(/-/g, "") + "@noiraunoir.com",
    "DTSTAMP:" + icsStamp(stamp),
    "DTSTART:" + icsStamp(start),
    "DTEND:" + icsStamp(end),
    icsFold("SUMMARY:" + icsEscape(summary || "Shoot with Noir au Noir")),
    location ? icsFold("LOCATION:" + icsEscape(location)) : "",
    focus ? icsFold("DESCRIPTION:" + icsEscape(focus)) : "",
    "END:VEVENT",
    "END:VCALENDAR"
  ].filter(Boolean).join("\r\n");
}

/* Same rule as the welcome: this mails an address the caller supplies,
   so the caller proves themselves first. */
async function sendShootInvite(request, env, cors) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400, cors);
  }

  const client = String(data.client || "").toLowerCase();
  const to = String(data.email || "").trim().slice(0, 120);
  const who = String(data.name || "").trim().slice(0, 60);
  const date = String(data.date || "");

  if (!data.key) return json({ error: "no key" }, 401, cors);
  if (!CLIENT_RE.test(client)) return json({ error: "unknown client" }, 400, cors);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return json({ error: "bad email" }, 400, cors);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "bad date" }, 400, cors);
  if (!await mayWrite(env, String(data.key))) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  const plan = await readJson(env, CLIENTS_REPO, `data/${client}.json`);
  if (!plan) return json({ error: "no portal by that name" }, 404, cors);
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    return json({ error: "mail is not configured on this worker" }, 503, cors);
  }

  const ok = await mailShootInvite(env, {
    to, who, client, date,
    time: String(data.time || ""),
    location: String(data.location || ""),
    focus: String(data.focus || "")
  });

  return ok ? json({ ok: true }, 200, cors) : json({ error: "the mail service refused it" }, 502, cors);
}

async function mailShootInvite(env, { to, who, client, date, time, location, focus }) {
  const first = who.split(/\s+/)[0];
  const pretty = prettyDate(date);
  const subject = "Confirmed: " + pretty + (time ? " at " + time : "");

  const ics = buildIcs({ slug: client, date, time, location, focus, stamp: Date.now() });

  const html = mailHtml({
    headline: "Your shoot is confirmed",
    lead: (first ? esc(first) + ", that" : "That") + " is the date locked in. " +
      "The invitation is attached, so it goes straight into your calendar.",
    detail: {
      label: "The day",
      big: pretty + (time ? ", " + time : ""),
      sub: [location, focus].filter(Boolean).join(" · ")
    },
    quote: "",
    action: { text: "See it in your portal", url: "https://noiraunoir.com/" + client + "/" },
    foot: "Anything you need to have ready is listed in your portal."
  });

  const text = [subject, "", location, focus, "",
    "https://noiraunoir.com/" + client + "/"].filter(Boolean).join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [to],
        reply_to: REPLY_TO,
        subject,
        html,
        text,
        attachments: [{
          filename: "shoot.ics",
          content: btoa(unescape(encodeURIComponent(ics)))
        }]
      })
    });
    if (!res.ok) console.log("shoot invite failed:", res.status, await res.text());
    else console.log("shoot invite sent for " + client);
    return res.ok;
  } catch (err) {
    console.log("shoot invite error:", String(err));
    return false;
  }
}

/* ============ WHO OPENED A PROPOSAL ============ */
/* Silence after sending a proposal is ambiguous. Opened three times
   and gone quiet is a follow up. Never opened is a different problem,
   probably that it went to a spam folder. Without this you cannot tell
   them apart, so you either chase too early or not at all.

   Counts live in one issue per proposal, labelled "seen", so this needs
   no new storage and no new token. */

async function recordSeen(request, env, ctx, cors) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400, cors);
  }

  const slug = String(data.client || "");
  if (!CLIENT_RE.test(slug)) return json({ error: "unknown proposal" }, 400, cors);

  /* A client opening their own page is not news worth a ping; only
     the date is kept, so the morning brief can tell when a client has
     gone quiet. Only for a client that has deliveries, so a made up
     name stores nothing. */
  if (data.kind === "portal") {
    const client = slug.toLowerCase();
    if (env.DELIVERIES) {
      ctx.waitUntil((async () => {
        try {
          const has = await env.DELIVERIES.list({ prefix: client + "/", limit: 1 });
          if (!has.objects.length) return;
          const before = await readRecord(env, openedKey(client)) || { count: 0 };
          await env.DELIVERIES.put(openedKey(client),
            JSON.stringify({ last: new Date().toISOString(), count: (before.count || 0) + 1 }),
            { httpMetadata: { contentType: "application/json" } });
        } catch (err) {
          console.log("could not note a portal open:", String(err));
        }
      })());
    }
    return json({ ok: true }, 202, cors);
  }

  /* Who and where, read off the request itself. Cloudflare hands these
     over with no extra service and no tracker on the page.

     None of it is written into the issue. That repo is public, and a
     client's address and device are theirs, not something to publish.
     It goes to Telegram, which only he reads. */
  const cf = request.cf || {};
  const who = {
    ip: request.headers.get("CF-Connecting-IP") || "",
    device: describeDevice(request.headers.get("User-Agent") || ""),
    place: [cf.city, cf.postalCode, cf.region, cf.country].filter(Boolean).join(", "),
    network: [cf.asOrganization, cf.asn ? "AS" + cf.asn : ""].filter(Boolean).join(" "),
    timezone: cf.timezone || "",
    // IP derived, so this is the area the address belongs to and not
    // where the person is standing. Precise location needs the browser
    // to ask them, and they have to press Allow.
    coords: (cf.latitude && cf.longitude) ? cf.latitude + "," + cf.longitude : ""
  };

  // an idea deck (i/<slug>/) reports the same way as a proposal
  ctx.waitUntil(countView(env, slug, who, data.kind === "idea" ? "idea" : "proposal"));
  return json({ ok: true }, 202, cors);
}

/* Enough to tell a phone from a laptop and one reader from another,
   from the user agent alone. */
function describeDevice(ua) {
  const os = /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) ? "iPad"
    : /Android/.test(ua) ? "Android"
    : /Macintosh|Mac OS X/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows"
    : /Linux/.test(ua) ? "Linux"
    : "";

  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : "";

  return [os, browser].filter(Boolean).join(", ") || "unknown device";
}

/* The two buttons at the end of an idea deck: "I like it" and "Change
   something". Only for a deck that exists, and only a Telegram message
   to him: nothing is mailed to anyone, so the worst a stranger with the
   link can do is send him a note, inside the per minute budget every
   address already has. */
async function ideaAnswer(request, env, cors) {
  if (request.method !== "POST") return json({ error: "POST only" }, 405, cors);
  let data;
  try { data = await request.json(); } catch { return json({ error: "invalid JSON" }, 400, cors); }

  const slug = String(data.client || "");
  if (!CLIENT_RE.test(slug)) return json({ error: "unknown idea" }, 400, cors);
  const answer = data.answer === "change" ? "change" : data.answer === "like" ? "like" : "";
  if (!answer) return json({ error: "no answer" }, 400, cors);

  const idea = await readProposal(env, CLIENTS_REPO, slug, "ideas");
  if (!idea) return json({ error: "unknown idea" }, 404, cors);

  const brand = String(idea.client || slug).trim();
  const name = String(data.name || "").trim().slice(0, 60);
  const note = String(data.note || "").trim().slice(0, 1000);

  await telegram(env, [
    "<b>" + esc(brand) + (answer === "like" ? " likes the idea</b>" : " wants something changed</b>"),
    name ? "From " + esc(name) : "",
    note ? "\n" + esc(note) : "",
    "",
    "https://noiraunoir.com/i/" + slug + "/"
  ].filter((l) => l !== "").join("\n"));

  return json({ ok: true }, 200, cors);
}

async function countView(env, slug, who, kind) {
  const idea = kind === "idea";
  const repo = CLIENTS_REPO;
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "mc-kresha-idea-box",
    "Content-Type": "application/json"
  };

  // a proposal that does not exist is not worth a record
  const proposal = await readProposal(env, repo, slug, idea ? "ideas" : "proposals");
  if (!proposal) return;
  const brand = String(proposal.client || slug).trim();
  const tag = (idea ? "idea:" : "proposal:") + slug;

  try {
    const labels = encodeURIComponent("seen," + tag);
    const found = await fetch(
      `https://api.github.com/repos/${repo}/issues?labels=${labels}&state=all&per_page=1`,
      { headers }
    );
    const existing = found.ok ? (await found.json())[0] : null;

    const now = new Date().toISOString();
    const before = existing ? (existing.body || "").match(/Opened (\d+) time/) : null;
    const count = (before ? Number(before[1]) : 0) + 1;

    // the issue records how often and when, and nothing about who
    const body = "Opened " + count + " time" + (count === 1 ? "" : "s") + ".\nLast on " + now;

    if (existing) {
      await fetch(`https://api.github.com/repos/${repo}/issues/${existing.number}`, {
        method: "PATCH", headers, body: JSON.stringify({ body })
      });
    } else {
      await fetch(`https://api.github.com/repos/${repo}/issues`, {
        method: "POST", headers,
        body: JSON.stringify({ title: (idea ? "Seen idea: " : "Seen: ") + brand, body, labels: ["seen", tag] })
      });
    }

    // every single open, as asked
    const w = who || {};
    await telegram(env, [
      "<b>" + esc(brand) + (idea ? " opened the idea</b>" : " opened the proposal</b>"),
      "",
      count === 1 ? "First time." : "That is " + count + " times now.",
      w.device ? esc(w.device) : "",
      w.place ? esc(w.place) : "",
      w.network ? esc(w.network) : "",
      w.timezone ? esc(w.timezone) : "",
      w.ip ? "IP " + esc(w.ip) : "",
      w.coords ? "Roughly https://www.google.com/maps?q=" + esc(w.coords) : "",
      "",
      "https://noiraunoir.com/" + (idea ? "i/" : "p/") + slug + "/"
    ].filter((l) => l !== "").join("\n"));
  } catch (err) {
    console.log("could not record a view:", String(err));
  }
}

/* ============ WELCOME A NEW PORTAL ============ */
/* Every other route here either writes to a repo the worker owns or
   mails an address the worker already knows. This one mails an address
   the caller supplies, which is the definition of an open relay unless
   the caller proves themselves. So it does: the dashboard passes the
   admin key and it is checked against GitHub for write access to the
   clients repo before anything is sent. The key is used for that one
   call and never stored or logged. */

const CLIENTS_REPO = "vollerodaniele-rgb/clients";

/* Does this key belong to somebody who runs this studio. Asked of
   GitHub, not taken on trust, and the key is used for this one call
   and never stored or logged. Every route that mails an address the
   caller supplies goes through here first. */
async function mayWrite(env, key) {
  if (!key) return false;
  try {
    const res = await fetch(`https://api.github.com/repos/${CLIENTS_REPO}`, {
      headers: {
        "Authorization": "Bearer " + key,
        "Accept": "application/vnd.github+json",
        "User-Agent": "mc-kresha-idea-box"
      }
    });
    return res.ok && !!(await res.json()).permissions?.push;
  } catch (err) {
    console.log("could not check the key:", String(err));
    return false;
  }
}

async function sendWelcome(request, env, cors) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400, cors);
  }

  const key = String(data.key || "");
  const client = String(data.client || "").toLowerCase();
  const to = String(data.email || "").trim().slice(0, 120);
  const who = String(data.name || "").trim().slice(0, 60);

  if (!key) return json({ error: "no key" }, 401, cors);
  if (!CLIENT_RE.test(client)) return json({ error: "unknown client" }, 400, cors);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return json({ error: "bad email" }, 400, cors);

  if (!await mayWrite(env, key)) {
    return json({ error: "that key cannot write to this studio" }, 403, cors);
  }

  // and the portal has to exist, so a typo cannot mail a stranger
  const plan = await readJson(env, CLIENTS_REPO, `data/${client}.json`);
  if (!plan) return json({ error: "no portal by that name" }, 404, cors);

  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    return json({ error: "mail is not configured on this worker" }, 503, cors);
  }

  const ok = await mailWelcome(env, { to, who, client, plan });
  return ok
    ? json({ ok: true }, 200, cors)
    : json({ error: "the mail service refused it" }, 502, cors);
}

async function mailWelcome(env, { to, who, client, plan }) {
  const brand = String(plan.name || client).trim();
  const url = "https://noiraunoir.com/" + client + "/";
  const first = who.split(/\s+/)[0];
  const isProject = plan.kind === "project";

  const subject = "Your portal is ready";

  const html = welcomeMailHtml({
    greeting: first ? "Welcome, " + first + "." : "Welcome.",
    line: "Everything about our work together lives in one place now, and it stays up to date as we go.",
    brand,
    url,
    points: isProject
      ? [
          ["Where we are", "How far the work has got, and the date it lands."],
          ["The shoot day", "Time, place, and what we are filming."],
          ["Everything else", "What you are getting, the files when they are ready, and billing."]
        ]
      : [
          ["The plan", "What we film this month and when the shoot is."],
          ["The posting plan", "What goes out, and on which day."],
          ["Everything else", "Deliveries, documents and billing, all in one page."]
        ],
    closing: "There is a box at the bottom of the page for anything you want us to film. It reaches us straight away."
  });

  const text = [
    subject, "",
    (first ? "Welcome, " + first + "." : "Welcome."),
    "Everything about our work together lives in one place now:",
    url, "",
    "Noir au Noir", REPLY_TO
  ].join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], reply_to: REPLY_TO, subject, html, text })
    });
    if (!res.ok) console.log("welcome mail failed:", res.status, await res.text());
    else console.log("welcome mail sent for " + client);
    return res.ok;
  } catch (err) {
    console.log("welcome mail error:", String(err));
    return false;
  }
}

function welcomeMailHtml({ greeting, line, brand, url, points, closing }) {
  return glassShell([
    glassKicker(),
    glassHeading(greeting),
    glassText(esc(line)),
    glassPane(paneLabel("Your portal") + paneBig(brand, 0, 24)),
    glassButton("Open your portal", url),
    glassUrl(url),
    points && points.length ? glassLabel("What is in there") : "",
    points && points.length ? glassList(points, false) : "",
    glassText(esc(closing), 14),
    glassSignature()
  ]);
}

/* Reads any JSON file out of a repo. */
async function readJson(env, repo, path) {
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${repo}/main/${path}`, {
      headers: { "Authorization": "Bearer " + env.GITHUB_TOKEN },
      cf: { cacheTtl: 30, cacheEverything: true }
    });
    return res.ok ? await res.json() : null;
  } catch (err) {
    console.log("could not read " + path + ":", String(err));
    return null;
  }
}

/* Reads the proposal itself. Used for the brand in a subject line, and
   as the guard on client mail: no proposal, no mail to anybody. */
async function readProposal(env, repo, slug, folder) {
  try {
    const res = await fetch(
      `https://raw.githubusercontent.com/${repo}/main/${folder || "proposals"}/${encodeURIComponent(slug)}.json`,
      { headers: { "Authorization": "Bearer " + env.GITHUB_TOKEN }, cf: { cacheTtl: 60, cacheEverything: true } }
    );
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.log("could not read the proposal:", String(err));
    return null;
  }
}

/* The confirmation the client gets back. Every word of it is written
   here. Nothing they typed is quoted into it, because a mail leaving
   your own domain carrying a stranger's text is how a domain gets
   burned, and the form is reachable by anyone holding the link. */
async function emailClient(env, { proposal, to, name, chosen }) {
  // the shared Resend sender only reaches your own address, so client
  // mail waits until a verified domain of your own is configured
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    console.log("client mail skipped: needs RESEND_API_KEY and a MAIL_FROM on a verified domain");
    return false;
  }
  if (!proposal) {
    console.log("client mail skipped: no such proposal");
    return false;
  }

  const brand = String(proposal.client || "").trim();
  const pack = (proposal.packages || []).find((p) => p.name === chosen) || {};
  const steps = (proposal.process && proposal.process.steps || []).slice(0, 3);
  const first = String(name || "").trim().split(/\s+/)[0];

  const subject = "We have your choice of " + (chosen || "the package");

  const html = clientMailHtml({
    greeting: first ? "Thank you, " + first + "." : "Thank you.",
    line: "We have your choice of <strong style=\"color:#ffffff;\">" + esc(chosen || "the package") +
      "</strong>" + (brand ? " for " + esc(brand) : "") + ". Nothing else is needed from you today.",
    pack: {
      name: chosen || "",
      tag: pack.tag || "",
      price: pack.price || "",
      per: pack.per || ""
    },
    steps,
    closing: "We will be in touch shortly to fix the first date. Reply to this message any time."
  });

  const text = [
    subject,
    "",
    (first ? "Thank you, " + first + "." : "Thank you."),
    "We have your choice of " + (chosen || "the package") + (brand ? " for " + brand : "") + ".",
    "",
    ...steps.map((s, i) => (i + 1) + ". " + (s.title || "") + " " + (s.text || "")),
    "",
    "Noir au Noir",
    REPLY_TO
  ].join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [to],
        reply_to: REPLY_TO,
        subject,
        html,
        text
      })
    });
    if (!res.ok) console.log("client mail failed:", res.status, await res.text());
    else console.log("client mail sent");
    return res.ok;
  } catch (err) {
    console.log("client mail error:", String(err));
    return false;
  }
}

function clientMailHtml({ greeting, line, pack, steps, closing }) {
  const packRows = pack.name
    ? paneBig(pack.name, 24, pack.tag || pack.price ? 4 : 24) +
      (pack.tag ? paneSmall(esc(pack.tag), pack.price ? 4 : 24, GLASS.dim) : "") +
      (pack.price ? paneSmall(`<span style="color:${GLASS.ink};">${esc(pack.price)}</span> ${esc(pack.per || "")}`, 24, GLASS.quiet) : "")
    : "";
  return glassShell([
    glassKicker(),
    glassHeading(greeting),
    // `line` is built by the caller from the proposal, not by a stranger
    glassText(line, 16, GLASS.dim),
    pack.name ? glassPane(packRows) : "",
    steps && steps.length ? glassLabel("What happens next", 34) : "",
    steps && steps.length ? glassList(steps.map((st) => [st.title, st.text]), true) : "",
    glassText(esc(closing), 20),
    glassSignature()
  ]);
}

/* One shell every other mail is poured into, so a new kind of mail is a
   few lines rather than another wall of table markup. `lead` and
   `detail.subHtml` are inserted as they are: callers build them, and
   never from anything somebody else typed. */
function mailHtml({ headline, lead, detail, quote, action, foot }) {
  const sub = detail.sub || detail.subHtml;
  return glassShell([
    glassKicker(),
    glassHeading(headline),
    glassText(lead, 14, GLASS.dim),
    glassPane(
      paneLabel(detail.label) +
      paneBig(detail.big, 0, sub ? 6 : 24) +
      (sub ? paneSmall(detail.subHtml || esc(detail.sub), 22, GLASS.quiet) : ""),
      26),
    quote ? glassLabel("They added", 26) : "",
    quote ? glassText(`<span style="font-style:italic;color:${GLASS.ink};">&ldquo;${esc(quote)}&rdquo;</span>`, 8) : "",
    // optional: a reminder has nothing to click
    action ? glassButton(action.text, action.url, 30) : "",
    glassFoot(foot)
  ]);
}

function prettyDate(iso) {
  const d = new Date(iso + "T00:00:00Z");
  if (isNaN(d.getTime())) return iso;
  return d.getUTCDate() + " " +
    ["January","February","March","April","May","June","July",
     "August","September","October","November","December"][d.getUTCMonth()] + " " +
    d.getUTCFullYear();
}

/* ============ THE MORNING BRIEF ============ */
/* One message at eight, saying what needs him today.

   The system knows a great deal that nobody looks at: a call at
   eleven, a number left on Sunday that has not been rung, a proposal
   opened four times and never accepted, a month that is two thirds
   gone with three reels delivered. All of it sits there until he
   thinks to open the dashboard.

   Silent when there is nothing, like the health check, so a quiet
   morning reads as a quiet morning. Once a week it says so out loud,
   because a brief that has silently stopped working looks exactly the
   same as a week with nothing in it. */

const BRIEF_REPO = "vollerodaniele-rgb/clients";
// example portals shown to prospects; anything they do is not real
const DEMO_CLIENTS = ["demo", "_example"];

const BRIEF_RESERVED = ["admin", "assets", "data", "_template", "p", "proposals",
                        "_proposal", "i", "boxes", "_box", "uploads"];

function hourThere(tz) {
  return Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hour: "2-digit", hour12: false
  }).format(new Date(Date.now())));
}

const weekdayThere = (tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short" }).format(new Date());

/* Every client's plan, read the same way the dashboard reads them, so
   the brief can never disagree with what a client is being shown. */
async function clientPlans(env) {
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "mc-kresha-idea-box"
  };

  const out = [];
  try {
    const listed = await fetch(`https://api.github.com/repos/${BRIEF_REPO}/contents/data`, { headers });
    if (!listed.ok) return out;

    const names = (await listed.json())
      .filter((f) => f.type === "file" && f.name.endsWith(".json") && !f.name.startsWith("_"))
      .map((f) => f.name.replace(/\.json$/, ""))
      .filter((n) => !BRIEF_RESERVED.includes(n));

    for (const name of names) {
      const res = await fetch(
        `https://raw.githubusercontent.com/${BRIEF_REPO}/main/data/${encodeURIComponent(name)}.json`,
        { headers: { "Authorization": "Bearer " + env.GITHUB_TOKEN } }
      );
      if (!res.ok) continue;
      const plan = await res.json();
      // the example portals never need him: no shoots, months or quiet clients from them
      if (plan.rolling || plan.notice || DEMO_CLIENTS.includes(name.toLowerCase())) continue;
      out.push({ name, plan });
    }
  } catch (err) {
    console.log("brief could not read the clients:", String(err));
  }
  return out;
}

/* Which proposals have been opened, and which of those were accepted.
   Both are already recorded as issues, so this only has to read. */
async function proposalState(env, withAccepted) {
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "mc-kresha-idea-box"
  };

  const out = [];
  try {
    const res = await fetch(
      `https://api.github.com/repos/${BRIEF_REPO}/issues?labels=seen&state=all&per_page=100`,
      { headers }
    );
    if (!res.ok) return out;

    const accepted = await fetch(
      `https://api.github.com/repos/${BRIEF_REPO}/issues?labels=accepted&state=all&per_page=100`,
      { headers }
    );
    const taken = accepted.ok
      ? new Set((await accepted.json()).flatMap((i) =>
          (i.labels || []).map((l) => (l.name || l)).filter((n) => String(n).startsWith("proposal:"))))
      : new Set();

    for (const issue of await res.json()) {
      const slug = (issue.labels || [])
        .map((l) => String(l.name || l))
        .find((n) => n.startsWith("proposal:"));
      if (!slug || (taken.has(slug) && !withAccepted)) continue;

      const body = issue.body || "";
      out.push({
        slug,
        accepted: taken.has(slug),
        brand: String(issue.title || "").replace(/^Seen:\s*/, ""),
        opens: Number((body.match(/Opened (\d+) time/) || [])[1] || 0),
        lastOpen: (body.match(/Last on (\S+)/) || [])[1] || ""
      });
    }
  } catch (err) {
    console.log("brief could not read the proposals:", String(err));
  }
  return out;
}

const daysSince = (iso) => {
  const then = Date.parse(iso || "");
  return then ? Math.floor((Date.now() - then) / 86400000) : 0;
};

/* Clients slipping away before they say so. Two signs:

   - told their delivery is ready, and three days later they still
     have not opened their page;
   - no shoot in 45 days and none booked (monthly and reels clients;
     an event client is a one off, so silence there is normal).

   Each shows on the day it starts and then every Monday, so a client
   who stays quiet is a weekly nudge rather than a daily one.

   Page opens are only known from 28 Nov 2026 on, so a delivery told
   before that is never called unopened: they may well have opened it. */
const QUIET_OPENS_FROM = "2026-11-28";
const QUIET_UNOPENED_DAYS = 3;
const QUIET_NO_SHOOT_DAYS = 45;

async function goingQuiet(env, plans, today, monday) {
  const out = [];
  if (!env.DELIVERIES) return out;
  const plural = (n, one) => n + " " + one + (n === 1 ? "" : "s");

  for (const { name, plan } of plans) {
    if (plan.rolling || name === "demo") continue;
    const brand = plan.name || name;
    try {
      // the last delivery they were told about
      const toldList = await env.DELIVERIES.list({ prefix: "_told/" + name + "/", limit: 100 });
      const lastKey = toldList.objects.map((o) => o.key).sort().pop();
      const told = lastKey ? await readRecord(env, lastKey) : null;
      const month = lastKey ? lastKey.split("/").pop().replace(/\.json$/, "") : "";
      const opened = await readRecord(env, openedKey(name));

      if (told && told.at && told.at.slice(0, 10) >= QUIET_OPENS_FROM &&
          !(opened && opened.last && opened.last > told.at)) {
        const age = daysSince(told.at);
        // a month on, the "nothing in 45 days" line below says it better
        if (age >= QUIET_UNOPENED_DAYS && age <= 30 && (monday || age === QUIET_UNOPENED_DAYS)) {
          out.push(brand + " has not opened " + readyMonthName(plan, month) +
            ", told " + plural(age, "day") + " ago");
        }
      }

      if (plan.kind === "event") continue;
      const shoot = (plan.nextShoot && plan.nextShoot.date) || "";
      if (shoot >= today) continue;   // one is booked
      const last = [shoot, told && told.at ? told.at.slice(0, 10) : ""].filter(Boolean).sort().pop();
      if (!last) continue;
      const age = daysSince(last + "T12:00:00Z");
      if (age >= QUIET_NO_SHOOT_DAYS && (monday || age === QUIET_NO_SHOOT_DAYS)) {
        const seen = opened && opened.last ? ", page last opened " + plural(daysSince(opened.last), "day") + " ago" : "";
        out.push(brand + ": nothing in " + plural(age, "day") + " (last " + prettyDate(last) + "), no shoot booked" + seen);
      }
    } catch (err) {
      console.log("quiet check failed for " + name + ":", String(err));
    }
  }
  return out;
}

async function morningBrief(env, sayNothing, tz = SHOOT_TZ) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;

  const today = todayThere(tz);
  const soon = addDays(today, 3);
  const lines = [];

  /* --- what is happening --- */
  const coming = [];

  if (env.DELIVERIES) {
    const ctz = await callTz(env);
    for (const raw of await readBookings(env)) {
      const b = { ...raw, ...wallIn(callStart(raw), ctz) };
      if (b.date >= today && b.date <= soon) {
        coming.push({
          date: b.date, time: b.time,
          what: (b.via === "video" ? "Video call, " : "Call, ") + b.name + (b.via !== "video" && b.phone ? ", " + b.phone : "")
        });
      }
    }
  }

  const plans = await clientPlans(env);
  for (const { plan } of plans) {
    const shoot = plan.nextShoot || {};
    if (shoot.date && shoot.date >= today && shoot.date <= soon) {
      coming.push({
        date: shoot.date, time: shoot.time || "",
        what: "Shoot, " + (plan.name || "a client") + (shoot.location ? ", " + shoot.location : "")
      });
    }
  }

  coming.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  if (coming.length) {
    lines.push("<b>Next three days</b>");
    for (const c of coming) {
      const when = c.date === today ? "Today" : c.date === addDays(today, 1) ? "Tomorrow" : prettyDate(c.date);
      lines.push(esc(when + (c.time ? " " + c.time : "") + " · " + c.what));
    }
  }

  /* --- what is waiting on him --- */
  const waiting = [];

  if (env.DELIVERIES) {
    for (const ask of await readAsks(env)) {
      if (ask.done) continue;
      const age = daysSince(ask.at);
      waiting.push("Ring " + ask.name + " on " + ask.phone +
        (age ? " (" + age + " day" + (age === 1 ? "" : "s") + " ago)" : " (today)"));
    }
  }

  const leads = env.DELIVERIES ? await readMany(env, DESK_KINDS.lead) : [];
  const onBoard = new Set();
  for (const l of leads) {
    if (l.stage === "won" || l.stage === "lost") continue;
    if (!l.next || l.next > today) continue;
    if (l.proposal) onBoard.add("proposal:" + l.proposal);
    waiting.push("Follow up with " + l.name + (l.stage === "proposal" ? ": proposal sent" : l.stage === "idea" ? ": idea sent" : "") +
      (l.sent ? " " + prettyDate(l.sent) : "") + (l.phone ? ", " + l.phone : ""));
  }

  if (env.DELIVERIES) {
    const open = {};
    for (const n of await readMany(env, NOTE_PREFIX)) if (!n.done) open[n.client] = (open[n.client] || 0) + 1;
    for (const [client, n] of Object.entries(open)) {
      waiting.push(client.toUpperCase() + " asked for " + n + " change" + (n === 1 ? "" : "s") + " to their films");
    }
    const stuck = ((await readRecord(env, REFUSED_KEY)) || {}).list || [];
    for (const r of stuck) {
      if (!r.solved) waiting.push((r.name || "Somebody") + " tried to book and could not" + (r.phone || r.email ? ", " + (r.phone || r.email) : ""));
    }
  }

  for (const p of await proposalState(env)) {
    if (!p.opens || onBoard.has(p.slug)) continue;
    const age = daysSince(p.lastOpen);
    waiting.push(p.brand + " opened the proposal " + p.opens + " time" + (p.opens === 1 ? "" : "s") +
      ", last " + (age ? age + " day" + (age === 1 ? "" : "s") + " ago" : "today") + ", not accepted");
  }

  if (env.DELIVERIES) {
    const listed = await env.DELIVERIES.list({ prefix: TRANSFER_PREFIX, limit: 1000 });
    for (const o of listed.objects) {
      if (!o.key.endsWith("/meta.json")) continue;
      try {
        const meta = await (await env.DELIVERIES.get(o.key)).json();
        if (!meta.sent || !meta.sent.length) continue;
        if (Object.keys(meta.downloads || {}).length) continue;
        const age = daysSince(meta.sent[meta.sent.length - 1].at);
        if (age < 2) continue;   // give them a day or two before nagging
        waiting.push((meta.title || "A transfer") + " sent " + age + " days ago, nothing downloaded");
      } catch { /* one unreadable transfer should not stop the brief */ }
    }
  }

  if (waiting.length) {
    if (lines.length) lines.push("");
    lines.push("<b>Waiting on you</b>");
    for (const w of waiting) lines.push(esc(w));
  }

  /* --- months running out of road --- */
  const behind = [];
  const dayOfMonth = Number(today.slice(8));
  const inMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
  const left = inMonth - dayOfMonth;

  if (left <= 10) {
    for (const { plan } of plans) {
      const month = (plan.months || []).find((m) => m.status === "active");
      if (!month || !month.reels || !month.reels.total) continue;
      if (month.reels.done >= month.reels.total) continue;
      behind.push((plan.name || "A client") + ": " + month.reels.done + " of " + month.reels.total +
        " reels, " + left + " day" + (left === 1 ? "" : "s") + " of the month left");
    }
  }

  if (behind.length) {
    if (lines.length) lines.push("");
    lines.push("<b>Running out of month</b>");
    for (const b of behind) lines.push(esc(b));
  }

  const quiet = await goingQuiet(env, plans, today, sayNothing);
  if (quiet.length) {
    if (lines.length) lines.push("");
    lines.push("<b>Going quiet</b>");
    for (const q of quiet) lines.push(esc(q));
  }

  if (!lines.length) {
    if (sayNothing) await telegram(env, "<b>Nothing needs you today.</b>\n\nNo shoots or calls in the next three days, nobody waiting on a reply, and no month behind.");
    return;
  }

  await telegram(env, ["<b>This morning</b>", ""].concat(lines).join("\n"));
}

/* ============ REMINDING THEM THE DAY BEFORE ============ */
/* A call booked three weeks ago is a call somebody has forgotten.

   It goes out at eight the morning before rather than exactly
   twenty four hours ahead, because a nine o'clock call would
   otherwise be reminded at nine the previous morning, while they are
   opening up, and a late one at an hour nobody reads. Eight is when
   post gets looked at.

   Each booking is marked once reminded, so a cron that fires twice or
   a day that gets missed can never send it again. */

async function remindTomorrow(env) {
  if (!env.DELIVERIES || !env.RESEND_API_KEY || !env.MAIL_FROM) return;

  for (const booking of await readBookings(env)) {
    // tomorrow where they are, which is not always tomorrow here
    const g = guestWhen(booking);
    if (g.date !== addDays(todayThere(g.tz), 1) || booking.reminded) continue;
    if (!booking.email) continue;

    const sent = await mailReminder(env, booking);
    if (!sent) continue;

    booking.reminded = true;
    try {
      await env.DELIVERIES.put(bookingKey(booking.id), JSON.stringify(booking), {
        httpMetadata: { contentType: "application/json" }
      });
    } catch (err) {
      // it has gone out; failing to write the mark would only risk a
      // second one tomorrow, which is no longer tomorrow
      console.log("could not mark a reminder as sent:", String(err));
    }
  }
}

async function mailReminder(env, record) {
  const first = String(record.name || "").split(/\s+/)[0];
  const g = guestWhen(record);
  const when = prettyDate(g.date) + ", " + g.time + " (" + g.label + " time)";

  /* Only a booking made since moving existed has a secret, so older
     ones get the reply line alone rather than a button that could not
     know which call it meant. */
  const move = record.move
    ? { text: "Move the call", url: "https://noiraunoir.com/call/#move-" + record.move }
    : null;

  const video = record.via === "video" && record.meet;
  const html = mailHtml({
    headline: "We speak tomorrow",
    lead: (first ? esc(first) + ", a" : "A") +
      (video
        ? " reminder that our call is tomorrow. It is a video call (" + esc(videoName(record.meet)) + "): " +
          "open the link a minute before."
        : " reminder that our call is tomorrow. I will ring you, so there is " +
          "nothing for you to join and nothing to prepare."),
    detail: {
      label: "Tomorrow",
      big: when,
      // the character itself, never an entity: this line is escaped
      // downstream and an entity would arrive as its own source
      sub: (record.minutes || 20) + " minutes" + callHow(record)
    },
    quote: "",
    action: video ? { text: "Join the call", url: record.meet } : move,
    foot: video
      ? (move ? "Need another time? Move it here: " + move.url : "If something has come up, reply to this and we will find another time.")
      : move
        ? "Or just reply to this, whichever is easier."
        : "If something has come up, reply to this and we will find another time."
  });

  const text = [
    "We speak tomorrow",
    "",
    when + ", " + (record.minutes || 20) + " minutes.",
    callHowText(record),
    "",
    move ? "To move it: " + move.url : "If something has come up, just reply to this.",
    "",
    "Noir au Noir"
  ].filter(Boolean).join("\n");

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.RESEND_API_KEY).trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [record.email],
        reply_to: REPLY_TO,
        subject: "Tomorrow at " + g.time,
        html, text
      })
    });
    if (!res.ok) console.log("reminder failed:", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.log("reminder error:", String(err));
    return false;
  }
}

/* ============ HEALTH CHECK ============ */
/* The failure this exists for: a token is regenerated or loses a repo,
   every page still renders perfectly, and every form silently stops
   working. Nobody finds out until a client mentions it weeks later.
   This runs every morning and only speaks when something is wrong,
   with one all clear on Mondays so a silent checker cannot be mistaken
   for a healthy one. */

const EXPIRY_WARNING_DAYS = 14;

async function healthCheck(env, isMonday) {
  const problems = [];
  const notes = [];

  if (!env.GITHUB_TOKEN) {
    await telegram(env, "<b>Idea box relay is down</b>\n\nThere is no GitHub token on the worker at all. Every form on every site is failing.");
    return;
  }

  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "mc-kresha-idea-box"
  };

  // one entry per distinct repo, since several sites share one
  const repos = [...new Set(Object.values(SITES).map((s) => s.repo))];
  let expiry = "";

  for (const repo of repos) {
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}`, { headers });
      expiry = expiry || res.headers.get("github-authentication-token-expiration") || "";

      if (res.status === 401) {
        problems.push(esc(repo) + ": the token was refused. It has been regenerated or revoked.");
      } else if (res.status === 403 || res.status === 404) {
        problems.push(esc(repo) + ": the token no longer reaches this repo (" + res.status + ").");
      } else if (!res.ok) {
        problems.push(esc(repo) + ": GitHub answered " + res.status + ".");
      } else {
        // a fine grained token reports what it may actually do here,
        // and filing an issue needs more than read
        const body = await res.json();
        if (body.permissions && body.permissions.push === false) {
          problems.push(esc(repo) + ": read only. Submissions will fail.");
        }
      }
    } catch (err) {
      problems.push(esc(repo) + ": could not be reached (" + esc(String(err)) + ").");
    }
  }

  const days = daysUntil(expiry);
  if (days !== null && days <= EXPIRY_WARNING_DAYS) {
    const when = days <= 0 ? "has expired" : "expires in " + days + " day" + (days === 1 ? "" : "s");
    problems.push("The idea-box-relay token " + when + " (" + esc(expiry.slice(0, 10)) + "). " +
      "Regenerate it on GitHub with a new expiry, then paste the new value into the worker's GITHUB_TOKEN secret on Cloudflare.");
  } else if (days !== null) {
    notes.push("Token good for another " + days + " days.");
  }

  // a dead mail key is the same silent failure as a dead github one:
  // everything looks fine and nothing arrives
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/domains", {
        headers: { "Authorization": "Bearer " + env.RESEND_API_KEY }
      });
      // a sending only key is allowed to send but not to read domains,
      // so a refusal here is not evidence of anything and must never
      // become a weekly false alarm
      if (res.status === 401 || res.status === 403) {
        notes.push("Mail key present, not checkable (a sending only key cannot be read).");
      } else if (!res.ok) {
        notes.push("Resend answered " + res.status + " on the check.");
      } else if (!env.MAIL_TO) {
        problems.push("There is a Resend key but no MAIL_TO, so nothing has anywhere to go.");
      } else {
        notes.push("Mail is working.");
      }
    } catch (err) {
      notes.push("Could not reach Resend (" + esc(String(err)) + ").");
    }
  }

  // the pages people are actually sent to, fetched the way a visitor would
  for (const page of HEALTH_PAGES) {
    try {
      const res = await fetch(page, { headers: { "User-Agent": "noir-health-check" }, cf: { cacheTtl: 0 } });
      if (!res.ok) problems.push(esc(page) + " answers " + res.status + ".");
    } catch (err) {
      problems.push(esc(page) + " could not be reached (" + esc(String(err)) + ").");
    }
  }

  // the storage deliveries live in: a tiny file written, read back and removed
  if (env.DELIVERIES) {
    try {
      const probe = "_health/probe.txt";
      const stamp = String(Date.now());
      await env.DELIVERIES.put(probe, stamp);
      const back = await env.DELIVERIES.get(probe);
      if (!back || (await back.text()) !== stamp) problems.push("File storage wrote a file but did not give it back.");
      await env.DELIVERIES.delete(probe);
    } catch (err) {
      problems.push("File storage failed (" + esc(String(err)) + "). Deliveries and portals cannot load films.");
    }
  } else {
    problems.push("File storage is not connected to the worker. Deliveries cannot load.");
  }

  // Telegram is where every alarm goes, so it gets checked too, and a
  // broken Telegram is reported by mail instead
  let telegramOk = true;
  if (env.TELEGRAM_BOT_TOKEN) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`);
      telegramOk = res.ok;
    } catch {
      telegramOk = false;
    }
  } else {
    telegramOk = false;
  }
  if (!telegramOk) problems.push("Telegram refused the bot token, so bookings and alarms are not reaching your phone.");

  if (problems.length) {
    const sent = telegramOk && await telegram(env, [
      "<b>Something is broken</b>",
      "",
      ...problems.map((p) => "• " + p),
      "",
      "Pages may still look fine, which is why this needs doing today.",
      "https://dash.cloudflare.com"
    ].join("\n"));
    if (!sent) await alarmByMail(env, "Something is broken", problems);
    return;
  }

  if (isMonday) {
    const usage = await readUsage(env, true);
    await telegram(env, [
      "<b>All good</b>",
      "",
      esc(String(repos.length)) + " repos reachable, submissions working.",
      ...notes.map((n) => esc(n)),
      ...usageLines(usage).map((l) => esc(l))
    ].join("\n"));
  }
}

/* The pages that matter if they are down: the booking page every link
   points at, the reels page, and the admin he works from. */
const HEALTH_PAGES = [
  "https://noiraunoir.com/call/",
  "https://noiraunoir.com/reels/",
  "https://noiraunoir.com/admin/"
];

/* When Telegram itself is the thing that broke, the alarm has to go
   another way. Plain text on purpose: it is for him, and it must
   arrive even if everything fancy is failing. */
async function alarmByMail(env, subject, lines) {
  if (!env.RESEND_API_KEY || !env.MAIL_TO) {
    console.log("alarm could not be sent anywhere: " + subject + ": " + lines.join(" | "));
    return false;
  }
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: { "Authorization": "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: env.MAIL_FROM || DEFAULT_FROM,
        to: [env.MAIL_TO],
        subject: "Noir au Noir: " + subject,
        // the lines were written for Telegram, so its markup comes off
        text: lines.map((l) => "- " + String(l).replace(/<[^>]+>/g, "").replace(/&amp;/g, "&")).join("\n") +
          "\n\nSent by the relay because Telegram could not be used."
      })
    });
    return res.ok;
  } catch (err) {
    console.log("alarm mail failed:", String(err));
    return false;
  }
}

/* ============ DEPLOY WATCH ============ */
/* Saving from the admin commits to the repo, and GitHub Pages then
   publishes it. Twice that second step failed without a word: the save
   said done, the site kept the old version, and nobody knew until it
   was checked by hand. What fixed it both times was simply publishing
   again. So every ten minutes this looks at the last publish; a failed
   one is published again straight away, quietly, and only a second
   failure, or a publish stuck for over forty minutes, reaches him. */
const DEPLOY_WORKFLOW = "pages build and deployment";
const REPUBLISH_MESSAGE = "Publish again: the last publish failed";
const STUCK_MINUTES = 40;

async function watchDeploys(env) {
  if (!env.GITHUB_TOKEN || !env.DELIVERIES) return;
  const headers = {
    "Authorization": "Bearer " + env.GITHUB_TOKEN,
    "Accept": "application/vnd.github+json",
    "User-Agent": "mc-kresha-idea-box"
  };

  let run;
  try {
    const res = await fetch(`https://api.github.com/repos/${CLIENTS_REPO}/actions/runs?per_page=10`, { headers });
    if (!res.ok) return; // GitHub having a moment is not an alarm; the next look is ten minutes away
    run = ((await res.json()).workflow_runs || []).find((r) => r.name === DEPLOY_WORKFLOW);
  } catch {
    return;
  }
  if (!run) return;

  const told = "_told/deploy/" + run.id;
  const already = async () => !!(await env.DELIVERIES.head(told));
  const remember = (what) => env.DELIVERIES.put(told, JSON.stringify({ what, at: new Date().toISOString() }));

  if (run.status === "completed" && run.conclusion === "failure") {
    if (await already()) return;
    const ours = String(run.head_commit && run.head_commit.message || "").startsWith(REPUBLISH_MESSAGE);
    if (!ours) {
      const again = await republish(headers, run.head_sha);
      await remember(again ? "republished" : "could not republish");
      if (again) return; // it will most likely go through; if not, the next failure is ours and he hears
    } else {
      await remember("failed twice");
    }
    const lines = [
      "The site did not publish" + (ours ? ", twice. Publishing again did not help." : ", and publishing again could not be started."),
      "The last save is in the repo but not on noiraunoir.com yet.",
      "Open the run on GitHub, or ask Claude to look: " + run.html_url
    ];
    const sent = await telegram(env, "<b>Site not published</b>\n\n" + lines.map((l) => esc(l)).join("\n"));
    if (!sent) await alarmByMail(env, "Site not published", lines);
    return;
  }

  if (run.status !== "completed" && Date.now() - Date.parse(run.created_at) > STUCK_MINUTES * 60000) {
    if (await already()) return;
    await remember("stuck");
    const lines = [
      "The site has been publishing for over " + STUCK_MINUTES + " minutes, which normally takes one or two.",
      run.html_url
    ];
    const sent = await telegram(env, "<b>Site publish stuck</b>\n\n" + lines.map((l) => esc(l)).join("\n"));
    if (!sent) await alarmByMail(env, "Site publish stuck", lines);
  }
}

/* An empty commit on main: nothing changes, but Pages publishes again.
   If something else lands on main at the same moment, that commit
   publishes too, which is just as good. */
async function republish(headers, failedSha) {
  const api = `https://api.github.com/repos/${CLIENTS_REPO}/git`;
  try {
    const ref = await fetch(api + "/ref/heads/main", { headers }).then((r) => r.ok ? r.json() : null);
    if (!ref) return false;
    const head = await fetch(api + "/commits/" + ref.object.sha, { headers }).then((r) => r.ok ? r.json() : null);
    if (!head) return false;
    const made = await fetch(api + "/commits", {
      method: "POST",
      headers,
      body: JSON.stringify({
        message: REPUBLISH_MESSAGE + " (" + String(failedSha).slice(0, 7) + ")",
        tree: head.tree.sha,
        parents: [ref.object.sha]
      })
    }).then((r) => r.ok ? r.json() : null);
    if (!made) return false;
    const moved = await fetch(api + "/refs/heads/main", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ sha: made.sha })
    });
    // 422 means main moved on in the meantime, and that newer commit publishes anyway
    return moved.ok || moved.status === 422;
  } catch (err) {
    console.log("republish failed:", String(err));
    return false;
  }
}

/* ============ USAGE METER ============ */
/* What keeps the bill at zero is staying inside the free allowances:
   Workers Free stops at 100,000 requests a day (it refuses, it never
   bills), and R2 is free up to 10 GB stored, a million writes and ten
   million reads a month, and billed past that. This reads the real
   numbers from Cloudflare's analytics and says so well before any of
   them is close.

   It needs a read only analytics key he makes himself, stored as the
   secret CF_ANALYTICS_TOKEN. Without it everything here stays silent
   and the admin says what to add. The account ID is not a secret: it
   is in every dashboard address. */
const CF_ACCOUNT = "86dbdda3d65af7cf00c3d6cd5067e0f1";
const FREE = { requests: 100000, storageBytes: 10 * 1e9, classA: 1000000, classB: 10000000 };
// warn once at each of these shares of an allowance
const USAGE_STEPS = [0.7, 0.9];

// how R2 bills each kind of call; deletes and the like are free
const R2_CLASS_A = new Set(["ListBuckets", "PutBucket", "ListObjects", "ListObjectsV2", "PutObject", "CopyObject",
  "CompleteMultipartUpload", "CreateMultipartUpload", "ListMultipartUploads", "UploadPart", "UploadPartCopy",
  "ListParts", "PutBucketEncryption", "PutBucketCors", "PutBucketLifecycleConfiguration"]);
const R2_CLASS_B = new Set(["HeadBucket", "HeadObject", "GetObject", "UsageSummary", "GetBucketEncryption",
  "GetBucketLocation", "GetBucketCors", "GetBucketLifecycleConfiguration"]);

/* Today's Workers requests (the allowance resets at 00:00 UTC), and,
   when asked, R2 so far this month: what is stored and how many calls. */
async function readUsage(env, withStorage) {
  if (!env.CF_ANALYTICS_TOKEN) return { missing: true };
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const storageFrom = new Date(now.getTime() - 2 * 86400000);

  const query = `query ($acct: string!, $day: Time!, $month: Time!, $recent: Time!, $now: Time!) {
    viewer { accounts(filter: { accountTag: $acct }) {
      workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $day, datetime_leq: $now }) {
        sum { requests errors }
        dimensions { scriptName }
      }
      ${withStorage ? `
      r2OperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $month, datetime_leq: $now }) {
        sum { requests }
        dimensions { actionType }
      }
      r2StorageAdaptiveGroups(limit: 100, filter: { datetime_geq: $recent, datetime_leq: $now }) {
        max { payloadSize metadataSize objectCount }
        dimensions { bucketName }
      }` : ""}
    } }
  }`;

  let body;
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "Authorization": "Bearer " + env.CF_ANALYTICS_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        variables: {
          acct: CF_ACCOUNT, day: dayStart.toISOString(), month: monthStart.toISOString(),
          recent: storageFrom.toISOString(), now: now.toISOString()
        }
      })
    });
    body = await res.json();
    if (!res.ok && !body.errors) return { error: "Cloudflare answered " + res.status };
  } catch (err) {
    return { error: String(err) };
  }
  if (body.errors && body.errors.length) {
    return { error: body.errors.map((e) => e.message).join("; ").slice(0, 300) };
  }

  const acct = body.data && body.data.viewer && body.data.viewer.accounts && body.data.viewer.accounts[0];
  if (!acct) return { error: "the key cannot see this account" };

  const scripts = {};
  let requests = 0;
  for (const g of acct.workersInvocationsAdaptive || []) {
    const n = g.sum.requests || 0;
    requests += n;
    const name = g.dimensions.scriptName || "?";
    scripts[name] = (scripts[name] || 0) + n;
  }
  const out = { day: dayStart.toISOString().slice(0, 10), requests, scripts };

  if (withStorage) {
    let classA = 0, classB = 0;
    for (const g of acct.r2OperationsAdaptiveGroups || []) {
      const t = g.dimensions.actionType;
      if (R2_CLASS_A.has(t)) classA += g.sum.requests || 0;
      else if (R2_CLASS_B.has(t)) classB += g.sum.requests || 0;
    }
    let bytes = 0, objects = 0;
    // the largest reading per bucket over the last two days is what is stored now
    for (const g of acct.r2StorageAdaptiveGroups || []) {
      bytes += (g.max.payloadSize || 0) + (g.max.metadataSize || 0);
      objects += g.max.objectCount || 0;
    }
    Object.assign(out, { month: monthStart.toISOString().slice(0, 7), classA, classB, bytes, objects });
  }
  return out;
}

const pct = (used, of) => Math.round((used / of) * 100);
const gb = (bytes) => (bytes / 1e9).toFixed(bytes < 1e9 ? 2 : 1) + " GB";

function usageLines(u) {
  if (!u || u.missing) return [];
  if (u.error) return ["Usage could not be read: " + u.error];
  const lines = ["Requests today: " + u.requests.toLocaleString("en-GB") + " of 100,000 free (" + pct(u.requests, FREE.requests) + "%)."];
  if (u.month) {
    lines.push("Storage: " + gb(u.bytes) + " of 10 GB free (" + pct(u.bytes, FREE.storageBytes) + "%).");
    lines.push("R2 this month: " + u.classA.toLocaleString("en-GB") + " writes of 1,000,000, " +
      u.classB.toLocaleString("en-GB") + " reads of 10,000,000.");
  }
  return lines;
}

/* Every ten minutes: today's requests against the daily allowance.
   Once a day, in the morning window: R2 against the monthly ones. Each
   step (70%, then 90%) is said once per day or month, never repeated. */
async function watchUsage(env) {
  if (!env.CF_ANALYTICS_TOKEN || !env.DELIVERIES) return;
  const now = new Date();
  const morning = now.getUTCHours() === 5 && now.getUTCMinutes() < 10;
  const u = await readUsage(env, morning);
  if (u.missing || u.error) {
    if (u.error) console.log("usage meter:", u.error);
    return;
  }
  // one line per run, so the live log shows the meter reading
  console.log("usage meter: " + u.requests + " requests today" + (u.month ? ", " + u.bytes + " bytes stored, " + u.objects + " files, " + u.classA + " writes, " + u.classB + " reads this month" : ""));

  const warnings = [];
  const check = async (name, used, of, period, what) => {
    for (const step of [...USAGE_STEPS].reverse()) {
      if (used / of < step) continue;
      const key = "_told/usage/" + period + "-" + name + "-" + Math.round(step * 100);
      if (await env.DELIVERIES.head(key)) return;
      await env.DELIVERIES.put(key, new Date().toISOString());
      warnings.push(what + " is at " + pct(used, of) + "% of the free allowance.");
      return;
    }
  };

  await check("requests", u.requests, FREE.requests, u.day,
    "Today's Workers requests (" + u.requests.toLocaleString("en-GB") + " of 100,000)");
  if (u.month) {
    await check("storage", u.bytes, FREE.storageBytes, u.month, "R2 storage (" + gb(u.bytes) + " of 10 GB)");
    await check("classA", u.classA, FREE.classA, u.month, "R2 writes this month");
    await check("classB", u.classB, FREE.classB, u.month, "R2 reads this month");
  }
  if (!warnings.length) return;

  const lines = [
    ...warnings,
    "Workers stop at the limit and never bill; the count resets at midnight UTC (01:00 in Belgium in winter, 02:00 in summer).",
    "R2 past its free allowance does bill: $0.015 per GB a month, $4.50 per million writes, $0.36 per million reads.",
    "Top workers today: " + Object.entries(u.scripts).sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([n, c]) => n + " " + c.toLocaleString("en-GB")).join(", ")
  ];
  const sent = await telegram(env, "<b>Usage climbing</b>\n\n" + lines.map((l) => esc(l)).join("\n"));
  if (!sent) await alarmByMail(env, "Usage climbing", lines);
}

/* The admin's view of the same numbers. Guarded by the key like the
   other studio routes, since which workers run is nobody else's business. */
async function usageFor(request, env, cors) {
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  if (!await mayWrite(env, key)) return json({ error: "that key cannot write to this studio" }, 403, cors);
  const u = await readUsage(env, true);
  return json(Object.assign({ free: FREE }, u), 200, cors);
}

/* ============ HIS KEY ============ */
/* The admin cannot see when its own key expires: GitHub sends the date
   only in a header browsers are not allowed to read. So the admin asks
   here, the relay asks GitHub with that key, and hands back the date.
   The key is used for this one call and kept nowhere. */
async function keyInfo(request, env, cors) {
  const key = request.headers.get("X-Studio-Key") || "";
  if (!key) return json({ error: "no key" }, 401, cors);
  try {
    const res = await fetch(`https://api.github.com/repos/${CLIENTS_REPO}`, {
      headers: { "Authorization": "Bearer " + key, "Accept": "application/vnd.github+json", "User-Agent": "mc-kresha-idea-box" }
    });
    if (res.status === 401) return json({ ok: false, why: "refused" }, 200, cors);
    const expires = res.headers.get("github-authentication-token-expiration") || "";
    return json({ ok: res.ok, expires: expires.slice(0, 10), days: daysUntil(expires) }, 200, cors);
  } catch {
    return json({ error: "could not ask GitHub" }, 502, cors);
  }
}

/* GitHub hands back the token's expiry on every authenticated call,
   which is the only warning you get before it dies. */
function daysUntil(stamp) {
  if (!stamp) return null;
  // the header looks like "2026-11-05 16:22:41 UTC"
  const when = Date.parse(stamp.replace(" UTC", "Z").replace(" ", "T"));
  if (isNaN(when)) return null;
  return Math.floor((when - Date.now()) / 86400000);
}

/* Says which mail settings this worker can actually see, and whether
   Resend accepts the key. It reports presence and never a value, so
   opening it gives nothing away. The commonest cause of silence is a
   name typed slightly differently, or a secret added to the wrong
   worker, and neither is visible from the outside without this. */
async function mailSetup(env, cors) {
  const raw = String(env.RESEND_API_KEY || "");
  const key = raw.trim();

  const seen = {
    RESEND_API_KEY: !!env.RESEND_API_KEY,
    MAIL_TO: !!env.MAIL_TO,
    MAIL_FROM: env.MAIL_FROM ? "set" : "not set, using the shared sender"
  };

  // the shape only, never the value: enough to tell a truncated paste
  // from a stray space from something that is not a Resend key at all
  const shape = {
    startsWithRe: key.startsWith("re_"),
    plausibleLength: key.length >= 25 && key.length <= 60,
    hadSpaceOrNewline: raw !== key,
    looksLikeAnEmail: key.includes("@")
  };

  if (!env.RESEND_API_KEY || !env.MAIL_TO) {
    return json({
      sending: false,
      seen,
      shape,
      step: "Add the missing one as a variable on this worker, spelled exactly as above, then deploy."
    }, 200, cors);
  }

  let verdict = "unknown";
  let domains = [];
  let readDomains = false;   // whether the list could be read at all
  try {
    const res = await fetch("https://api.resend.com/domains", {
      headers: { "Authorization": "Bearer " + key }
    });
    // Resend has two kinds of key. A sending only key can post mail but
    // is not allowed to read domains, so a refusal on this call says
    // nothing about whether mail works.
    verdict = res.ok ? "accepted"
      : (res.status === 401 || res.status === 403)
        ? "cannot be read, which is normal for a sending only key"
        : "refused (" + res.status + ")";
    if (res.ok) {
      readDomains = true;
      const body = await res.json();
      domains = (body.data || []).map((d) => d.name + ": " + d.status);
    }
  } catch (err) {
    verdict = "could not reach Resend";
  }

  // settings present and the key well formed is as far as a check can
  // get without actually sending. The proof is a real submission.
  const armed = shape.startsWithRe && shape.plausibleLength && !!env.MAIL_TO;

  return json({
    sending: armed,
    seen,
    key: verdict,
    shape,
    verifiedDomains: domains,
    /* An empty list means one of two very different things, and saying
       the alarming one as fact was wrong: a sending only key is not
       allowed to read domains at all, so it always comes back empty
       however healthy the account is. */
    note: domains.length
      ? "Mail can go to anyone at a verified domain."
      : readDomains
        ? "No domain verified, so Resend will only deliver to the address the account was opened with."
        : "This key cannot list domains, which is normal for a sending only key. It says nothing either way about whether a domain is verified."
  }, 200, cors);
}

/* One time helper: message the bot, open this, and it tells you the
   chat id to store. It goes quiet once the chat id is configured, and
   it never reveals the bot token. */
async function telegramSetup(env, cors) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return json({ step: "Add TELEGRAM_BOT_TOKEN as a secret on this worker first." }, 200, cors);
  }
  if (env.TELEGRAM_CHAT_ID) {
    return json({ done: "Notifications are configured. This helper is switched off." }, 200, cors);
  }

  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getUpdates`);
  if (!res.ok) {
    return json({ error: "Telegram refused the bot token (" + res.status + ")." }, 502, cors);
  }

  const data = await res.json();
  const chats = [];
  for (const u of data.result || []) {
    const chat = (u.message || u.channel_post || {}).chat;
    if (chat && !chats.some((c) => c.chat_id === chat.id)) {
      chats.push({ chat_id: chat.id, name: chat.first_name || chat.title || "" });
    }
  }

  return json(chats.length
    ? { step: "Store this as TELEGRAM_CHAT_ID on the worker.", chats }
    : { step: "Send your bot any message in Telegram, then reload this page." }, 200, cors);
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors }
  });
}
