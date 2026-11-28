import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/* ---------- Config ---------- */

const CINEMAS: Record<string, string> = {
  A0326: 'Cineplex Cinespace',
  A0274: 'CinemaxX',
  A0376: 'CineStar Kristall-Palast',
  A1625: 'Schauburg',
  A0588: 'Gondel',
  A0066: 'Atlantis',
  A1366: 'Cinema Ostertor',
  A0696: 'City 46',
  A1378: 'City-Filmtheater'
};
const DAYS_AHEAD = 14;
const OUTPUT = 'docs/showtimes.json';
const TMDB_IMG = 'https://image.tmdb.org/t/p';
const USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/* ---------- Types ---------- */

type Format = 'OV' | 'OmU' | 'OmeU';

interface Person { firstName: string | null; lastName: string | null }

interface FsShowtime {
  startsAt: string;
  diffusionVersion: string;
  tags: string[];
  data: { ticketing: { urls: string[]; provider: string }[] } | null;
}

interface FsMovie {
  internalId: number;
  title: string;
  originalTitle: string | null;
  runtime: string | null;
  languages: string[];
  genres: { tag: string }[];
  releases: { releaseDate: { date: string } | null }[];
  credits: { person: Person; position: { name: string } }[];
  cast: { nodes: { actor: Person | null; originalVoiceActor: Person | null }[] } | null;
}

interface FsResponse {
  error: boolean; message: string | null;
  results: { movie: FsMovie | null; showtimes: Record<string, FsShowtime[]> }[];
  pagination: { page: number | string; totalPages: number };
}

interface Screening { date: string; time: string; cinema: string; format: Format; ticketUrl: string | null }

interface Film {
  id: string;
  title: string;
  germanTitle: string;
  year: number | null;
  runtime: number | null;
  genres: string[];
  director: string | null;
  cast: string[];
  synopsis: string | null;
  poster: string | null;
  backdrop: string | null;
  trailer: string | null;
  screenings: Screening[];
}

interface Output { updated: string; cinemas: Record<string, string>; films: Film[] }

/* ---------- Small helpers ---------- */

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const berlinDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(d);

function nextDays(count: number): string[] {
  return Array.from({ length: count }, (_, i) => berlinDate(new Date(Date.now() + i * 86_400_000)));
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

const niceDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

const fullName = (p: Person) => [p.firstName, p.lastName].filter(Boolean).join(' ');

const titleCase = (tag: string) => tag.charAt(0) + tag.slice(1).toLowerCase().replace(/_/g, ' ');

function runtimeMinutes(text: string | null): number | null {
  if (!text) return null;
  const match = text.match(/(?:(\d+)\s*Std\.)?\s*(?:(\d+)\s*Min\.)?/);
  if (!match || (!match[1] && !match[2])) throw new Error(`Unknown runtime format: ${text}`);
  return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
}

/* ---------- Filmstarts ---------- */

async function fetchFilmstartsPage(cinema: string, date: string, page: number): Promise<FsResponse> {
  const url = `https://www.filmstarts.de/_/showtimes/theater-${cinema}/d-${date}/${page > 1 ? `p-${page}/` : ''}`;
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Filmstarts ${res.status} for ${url}`);
  const body = (await res.json()) as FsResponse;
  if (body.error) { console.log(`No program yet: ${url} (${body.message})`); return { ...body, results: [], pagination: { page, totalPages: 1 } }; }
  if (Number(body.pagination.page) !== page) throw new Error(`Filmstarts gave page ${body.pagination.page}, expected ${page}, for ${url}`);
  return body;
}

async function fetchFilmstartsDay(cinema: string, date: string): Promise<FsResponse['results']> {
  const first = await fetchFilmstartsPage(cinema, date, 1);
  const results = [...first.results];
  for (let page = 2; page <= first.pagination.totalPages; page++) {
    await sleep(300);
    results.push(...(await fetchFilmstartsPage(cinema, date, page)).results);
  }
  return results;
}

function formatOf(tags: string[]): Format {
  const subtitles = tags.filter(t => t.startsWith('Localization.Subtitle.'));
  if (subtitles.length === 0) return 'OV';
  if (subtitles.includes('Localization.Subtitle.English')) return 'OmeU';
  if (subtitles.includes('Localization.Subtitle.German')) return 'OmU';
  throw new Error(`Unknown subtitle tags: ${subtitles.join(', ')}`);
}

function toScreening(cinema: string, s: FsShowtime): Screening {
  const [date, time] = s.startsAt.split('T');
  const direct = s.data?.ticketing.find(t => t.provider === 'default');
  return { date, time: time.slice(0, 5), cinema, format: formatOf(s.tags), ticketUrl: direct?.urls[0] ?? null };
}

function toFilm(m: FsMovie): Omit<Film, 'synopsis' | 'poster' | 'backdrop' | 'trailer' | 'screenings'> {
  const release = m.releases.find(r => r.releaseDate)?.releaseDate?.date;
  const director = m.credits.find(c => c.position.name === 'DIRECTOR');
  return {
    id: String(m.internalId),
    title: m.originalTitle ?? m.title,
    germanTitle: m.title,
    year: release ? Number(release.slice(0, 4)) : null,
    runtime: runtimeMinutes(m.runtime),
    genres: m.genres.map(g => titleCase(g.tag)),
    director: director ? fullName(director.person) : null,
    cast: (m.cast?.nodes ?? [])
      .map(n => n.actor ?? n.originalVoiceActor)
      .filter((p): p is Person => p !== null)
      .slice(0, 4)
      .map(fullName)
  };
}

/* ---------- TMDB ---------- */

interface TmdbExtras { synopsis: string | null; poster: string | null; backdrop: string | null; trailer: string | null }

async function tmdb<T>(path: string, params: Record<string, string>): Promise<T> {
  const url = `https://api.themoviedb.org/3${path}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${requireEnv('TMDB_TOKEN')}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`TMDB ${res.status} for ${path}`);
  return (await res.json()) as T;
}

async function fetchTmdbExtras(title: string, year: number | null): Promise<TmdbExtras> {
  const search = await tmdb<{ results: { id: number }[] }>('/search/movie', {
    query: title,
    language: 'en-US',
    ...(year ? { year: String(year) } : {})
  });
  const hit = search.results[0];
  if (!hit) {
    console.log(`TMDB: no match for "${title}"`);
    return { synopsis: null, poster: null, backdrop: null, trailer: null };
  }
  const movie = await tmdb<{
    overview: string;
    poster_path: string | null;
    backdrop_path: string | null;
    videos: { results: { key: string; site: string; type: string; official: boolean }[] };
  }>(`/movie/${hit.id}`, { language: 'en-US', append_to_response: 'videos' });
  const trailers = movie.videos.results.filter(v => v.site === 'YouTube' && v.type === 'Trailer');
  return {
    synopsis: movie.overview || null,
    poster: movie.poster_path ? `${TMDB_IMG}/w500${movie.poster_path}` : null,
    backdrop: movie.backdrop_path ? `${TMDB_IMG}/w1280${movie.backdrop_path}` : null,
    trailer: (trailers.find(v => v.official) ?? trailers[0])?.key ?? null
  };
}

/* ---------- ntfy ---------- */

async function notifyNewFilms(films: Film[], cinemas: Record<string, string>): Promise<void> {
  const topic = requireEnv('NTFY_TOPIC');
  const [owner, repo] = requireEnv('GITHUB_REPOSITORY').split('/');
  const site = `https://${owner}.github.io/${repo}/`;
  for (const film of films) {
    const first = film.screenings[0];
    const res = await fetch('https://ntfy.sh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic,
        title: `New in English: ${film.title}`,
        message: `First showing ${niceDate(first.date)} at ${first.time}, ${cinemas[first.cinema]} (${first.format})`,
        tags: ['clapper'],
        click: `${site}#${film.id}`
      })
    });
    if (!res.ok) throw new Error(`ntfy ${res.status} for ${film.title}`);
  }
}

/* ---------- Main ---------- */

async function main(): Promise<void> {
  const movies = new Map<string, FsMovie>();
  const screenings = new Map<string, Screening[]>();

  for (const cinema of Object.keys(CINEMAS)) {
    for (const date of nextDays(DAYS_AHEAD)) {
      for (const { movie, showtimes } of await fetchFilmstartsDay(cinema, date)) {
        if (!movie || !movie.languages.includes('ENGLISH')) continue;
        const originals = Object.values(showtimes).flat().filter(s => s.diffusionVersion === 'ORIGINAL');
        if (originals.length === 0) continue;
        const id = String(movie.internalId);
        movies.set(id, movie);
        screenings.set(id, [...(screenings.get(id) ?? []), ...originals.map(s => toScreening(cinema, s))]);
      }
      await sleep(300);
    }
    console.log(`${CINEMAS[cinema]}: done`);
  }

  const films: Film[] = [];
  for (const [id, movie] of movies) {
    const base = toFilm(movie);
    const extras = await fetchTmdbExtras(base.title, base.year);
    const list = screenings.get(id)!.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    films.push({ ...base, ...extras, screenings: list });
  }
  films.sort((a, b) => (a.screenings[0].date + a.screenings[0].time).localeCompare(b.screenings[0].date + b.screenings[0].time));

  const previous: Output | null = existsSync(OUTPUT) ? JSON.parse(readFileSync(OUTPUT, 'utf8')) : null;
  const output: Output = { updated: new Date().toISOString(), cinemas: CINEMAS, films };
  writeFileSync(OUTPUT, JSON.stringify(output, null, 1));
  console.log(`Saved ${films.length} films with English screenings`);

  if (previous) {
    const known = new Set(previous.films.map(f => f.id));
    const fresh = films.filter(f => !known.has(f.id));
    await notifyNewFilms(fresh, CINEMAS);
    console.log(`Notified ${fresh.length} new films`);
  }
}

await main();
