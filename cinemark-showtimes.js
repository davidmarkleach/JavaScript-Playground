// Next Showtimes: finds Cinemark theatres near a ZIP and lists the next
// showtimes that still have seats, using Bowmark's Cinemark API
// (https://bowmark.ai/sites/cinemark). The same two functions are exposed to
// agents by the `bowmark-cinemark` MCP server in .mcp.json.

const API_BASE = "https://api.bowmark.ai";
const KEY_STORAGE = "bowmark-api-key";
const ZIP_STORAGE = "cinemark-last-zip";
const NEXT_LIMIT = 12; // rows in the "Next available" list
const LOW_SEATS = 15; // highlight showtimes with this many seats or fewer

const $ = (id) => document.getElementById(id);

const els = {
	keyPanel: $("key-panel"),
	keySummary: $("key-summary"),
	keyForm: $("key-form"),
	keyInput: $("key-input"),
	keyClear: $("key-clear"),
	searchForm: $("search-form"),
	zipInput: $("zip-input"),
	radiusInput: $("radius-input"),
	status: $("status"),
	theatreSection: $("theatre-section"),
	theatreList: $("theatre-list"),
	showtimeSection: $("showtime-section"),
	theatreName: $("theatre-name"),
	theatreMeta: $("theatre-meta"),
	dateSelect: $("date-select"),
	nextList: $("next-list"),
	movieList: $("movie-list"),
};

let currentTheatre = null;
let requestSeq = 0; // ignore responses from superseded requests

/* ---------------- API key ---------------- */

function getKey() {
	return localStorage.getItem(KEY_STORAGE) || "";
}

function refreshKeyUi() {
	const has = Boolean(getKey());
	els.keySummary.textContent = has ? "Bowmark API key ✓ saved" : "Bowmark API key (needed)";
	els.keyPanel.open = !has;
	els.keyInput.value = "";
}

els.keyForm.addEventListener("submit", (e) => {
	e.preventDefault();
	const key = els.keyInput.value.trim();
	if (!key) return;
	localStorage.setItem(KEY_STORAGE, key);
	refreshKeyUi();
	setStatus("Key saved.");
});

els.keyClear.addEventListener("click", () => {
	localStorage.removeItem(KEY_STORAGE);
	refreshKeyUi();
	setStatus("Key removed from this browser.");
});

/* ---------------- Bowmark calls ---------------- */

async function postJson(path, body) {
	const key = getKey();
	if (!key) {
		els.keyPanel.open = true;
		throw new Error("Add your Bowmark API key first.");
	}
	let res;
	try {
		res = await fetch(API_BASE + path, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	} catch {
		throw new Error("Couldn't reach api.bowmark.ai. Check your connection and try again.");
	}
	let data = null;
	try {
		data = await res.json();
	} catch {
		/* 502s can be plain text */
	}
	if (res.status === 401) throw new Error("Bowmark refused the API key. Check it and save it again.");
	if (res.status === 402) throw new Error("Your Bowmark account is out of usage or at its spend cap (bowmark.ai/dashboard/billing).");
	if (res.status === 429) throw new Error("Too many requests in flight. Wait a few seconds and try again.");
	if (!res.ok && !data) throw new Error(`Bowmark answered HTTP ${res.status}. Try again shortly.`);
	return data;
}

// Calls one Cinemark function and returns its `result`, following
// "running" answers until the run finishes.
async function callCinemark(fn, args) {
	let env = await postJson(`/v1/sites/cinemark/${fn}`, { args });
	for (let i = 0; env && env.status === "running" && env.runId && i < 10; i++) {
		env = await postJson("/v1/run", { runId: env.runId });
	}
	if (!env) throw new Error("Empty answer from Bowmark.");
	if (env.status === "needs_user") {
		const url = env.meta && env.meta.handoff && env.meta.handoff.url;
		throw new Error(url ? `Bowmark needs you to sign in first: ${url}` : "Bowmark needs a sign-in first.");
	}
	if (!env.ok || env.status === "error") {
		throw new Error(env.error || "Cinemark lookup failed.");
	}
	return env.result;
}

/* ---------------- UI helpers ---------------- */

function setStatus(msg, isError = false) {
	els.status.textContent = msg;
	els.status.classList.toggle("error", isError);
}

function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	Object.assign(node, props);
	for (const c of children) if (c != null) node.append(c);
	return node;
}

// "2026-12-18 19:30" -> "7:30 PM" (the theatre's own clock)
function formatLocal(localTime, startTime, timeZone) {
	if (localTime) {
		const [, hm] = localTime.split(" ");
		if (hm) {
			let [h, m] = hm.split(":").map(Number);
			const ampm = h >= 12 ? "PM" : "AM";
			h = h % 12 || 12;
			return `${h}:${String(m).padStart(2, "0")} ${ampm}`;
		}
	}
	return new Date(startTime).toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
		timeZone: timeZone || undefined,
	});
}

function formatDateLabel(iso) {
	const [y, m, d] = iso.split("-").map(Number);
	return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function minutesUntil(startTime) {
	return Math.round((new Date(startTime).getTime() - Date.now()) / 60000);
}

function relative(mins) {
	if (mins < 60) return `in ${mins} min`;
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	return m ? `in ${h}h ${m}m` : `in ${h}h`;
}

function seatsText(s) {
	if (s.soldOut) return "Sold out";
	if (s.seatsAvailable == null) return "";
	return `${s.seatsAvailable} seat${s.seatsAvailable === 1 ? "" : "s"} left`;
}

/* ---------------- Theatres ---------------- */

els.searchForm.addEventListener("submit", async (e) => {
	e.preventDefault();
	const zip = els.zipInput.value.trim();
	if (!/^\d{5}$/.test(zip)) {
		setStatus("Enter a 5-digit US ZIP code.", true);
		return;
	}
	localStorage.setItem(ZIP_STORAGE, zip);
	const seq = ++requestSeq;
	const btn = els.searchForm.querySelector("button");
	btn.disabled = true;
	els.showtimeSection.classList.add("hidden");
	setStatus("Finding Cinemark theatres…");
	try {
		const result = await callCinemark("findTheatres", {
			zipCode: zip,
			radiusMiles: Number(els.radiusInput.value),
		});
		if (seq !== requestSeq) return;
		const theatres = (result.theatres || []).filter((t) => !t.status || /open/i.test(t.status));
		renderTheatres(theatres);
		if (!theatres.length) {
			setStatus(`No open Cinemark theatres within ${result.radiusMiles} miles of ${zip}.`);
			return;
		}
		setStatus(`${theatres.length} theatre${theatres.length === 1 ? "" : "s"} found. Loading the nearest…`);
		selectTheatre(theatres[0]);
	} catch (err) {
		if (seq === requestSeq) setStatus(err.message, true);
	} finally {
		btn.disabled = false;
	}
});

function renderTheatres(theatres) {
	els.theatreList.replaceChildren();
	els.theatreSection.classList.toggle("hidden", !theatres.length);
	for (const t of theatres) {
		const place = [t.city, t.state].filter(Boolean).join(", ");
		const btn = el(
			"button",
			{ type: "button", className: "cm-theatre" },
			el("strong", { textContent: t.name }),
			el("span", { textContent: t.address + (place ? ` · ${place}` : "") }),
			t.amenities && t.amenities.length ? el("span", { textContent: t.amenities.slice(0, 3).join(" · ") }) : null
		);
		btn.dataset.id = t.theaterId;
		btn.addEventListener("click", () => selectTheatre(t));
		els.theatreList.append(btn);
	}
}

function selectTheatre(t) {
	currentTheatre = t;
	for (const b of els.theatreList.children) {
		b.classList.toggle("active", Number(b.dataset.id) === t.theaterId);
	}
	loadShowtimes(t, null, true);
}

/* ---------------- Showtimes ---------------- */

els.dateSelect.addEventListener("change", () => {
	if (currentTheatre) loadShowtimes(currentTheatre, els.dateSelect.value, false);
});

// `rollForward`: if nothing is left today, load the next date that has showtimes.
async function loadShowtimes(theatre, date, rollForward) {
	const seq = ++requestSeq;
	setStatus(`Loading showtimes at ${theatre.name}…`);
	els.dateSelect.disabled = true;
	try {
		const args = { theaterId: theatre.theaterId };
		if (date) args.date = date;
		const result = await callCinemark("getShowtimes", args);
		if (seq !== requestSeq) return;

		const upcoming = upcomingShowtimes(result.movies || []);
		const later = (result.availableDates || []).filter((d) => d > result.date);
		if (rollForward && !upcoming.length && later.length) {
			setStatus(`Nothing left today at ${theatre.name}. Checking ${formatDateLabel(later[0])}…`);
			return loadShowtimes(theatre, later[0], false);
		}

		renderShowtimes(result, upcoming);
		setStatus(
			upcoming.length
				? `Updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`
				: `No showtimes with open seats left on ${formatDateLabel(result.date)}.`
		);
	} catch (err) {
		if (seq === requestSeq) setStatus(err.message, true);
	} finally {
		if (seq === requestSeq) els.dateSelect.disabled = false;
	}
}

function upcomingShowtimes(movies) {
	const rows = [];
	for (const movie of movies) {
		for (const s of movie.showtimes || []) {
			if (s.soldOut || s.seatsAvailable === 0) continue;
			if (new Date(s.startTime).getTime() <= Date.now()) continue;
			rows.push({ movie, s });
		}
	}
	return rows.sort((a, b) => new Date(a.s.startTime) - new Date(b.s.startTime));
}

function renderShowtimes(result, upcoming) {
	const t = result.theatre || currentTheatre;
	const tz = t.timeZone;
	els.showtimeSection.classList.remove("hidden");
	els.theatreName.replaceChildren(
		t.url ? el("a", { href: t.url, target: "_blank", rel: "noopener", textContent: t.name }) : t.name
	);
	els.theatreMeta.textContent = [t.address, [t.city, t.state].filter(Boolean).join(", "), t.phone]
		.filter(Boolean)
		.join(" · ");

	// Date picker
	const dates = result.availableDates && result.availableDates.length ? result.availableDates : [result.date];
	els.dateSelect.replaceChildren(
		...dates.map((d) => el("option", { value: d, textContent: formatDateLabel(d), selected: d === result.date }))
	);

	// Next available
	els.nextList.replaceChildren();
	if (!upcoming.length) {
		els.nextList.append(el("li", { className: "cm-empty", textContent: "Nothing with open seats left for this date." }));
	}
	for (const { movie, s } of upcoming.slice(0, NEXT_LIMIT)) {
		const mins = minutesUntil(s.startTime);
		els.nextList.append(
			el(
				"li",
				{},
				el("span", { className: "time", textContent: formatLocal(s.localTime, s.startTime, tz) }),
				el(
					"span",
					{},
					el("span", { className: "title", textContent: movie.title }),
					el("span", { className: "sub", textContent: ` · ${s.format}${movie.rating ? ` · ${movie.rating}` : ""}` })
				),
				el("span", {
					className: "sub right",
					textContent: [mins < 24 * 60 ? relative(mins) : "", seatsText(s)].filter(Boolean).join(" · "),
				})
			)
		);
	}

	// By movie: sorted by each movie's next open showtime
	const nextStart = new Map();
	for (const { movie, s } of upcoming) if (!nextStart.has(movie)) nextStart.set(movie, new Date(s.startTime));
	const movies = [...(result.movies || [])].sort(
		(a, b) => (nextStart.get(a) || Infinity) - (nextStart.get(b) || Infinity) || a.title.localeCompare(b.title)
	);

	els.movieList.replaceChildren();
	for (const movie of movies) {
		const meta = [movie.rating, movie.runtimeMinutes ? `${movie.runtimeMinutes} min` : null, movie.genre]
			.filter(Boolean)
			.join(" · ");
		const chips = el("div", { className: "cm-chips" });
		const shows = [...(movie.showtimes || [])].sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
		for (const s of shows) {
			const past = new Date(s.startTime).getTime() <= Date.now();
			const cls = ["cm-chip"];
			if (past) cls.push("past");
			else if (s.soldOut || s.seatsAvailable === 0) cls.push("soldout");
			else if (s.seatsAvailable != null && s.seatsAvailable <= LOW_SEATS) cls.push("low");
			chips.append(
				el("span", {
					className: cls.join(" "),
					textContent: `${formatLocal(s.localTime, s.startTime, tz)} · ${s.format}`,
					title: [seatsText(s), ...(s.experiences || [])].filter(Boolean).join(" · "),
				})
			);
		}
		const titleNode = movie.url
			? el("a", { href: movie.url, target: "_blank", rel: "noopener", textContent: movie.title })
			: movie.title;
		els.movieList.append(
			el(
				"article",
				{ className: "cm-movie" },
				movie.posterUrl ? el("img", { src: movie.posterUrl, alt: "", loading: "lazy" }) : null,
				el("div", {}, el("h4", {}, titleNode), el("p", { className: "meta", textContent: meta }), chips)
			)
		);
	}
}

/* ---------------- Init ---------------- */

refreshKeyUi();
els.zipInput.value = localStorage.getItem(ZIP_STORAGE) || "";
