/**
 * Deterministic loopback mock Maxima Library Lookup Service v2 server for Playwright E2E tests
 * (feature 021, contracts/lookup-v2.md). Implements POST /index.php?option=com_maxlib&controller=lookupv2
 * with full parity for verify, search, and exists across persons, 3-tab author series, publishers,
 * and 2-tab publisher series, plus injectable auth/rate-limit/error/slow-delay modes.
 */

import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type MockMaximaErrorMode =
  | 'ok'
  | 'unauthorized'
  | 'invalid_token'
  | 'account_disabled'
  | 'https_required'
  | 'wrong_version'
  | 'rate_limited'
  | 'server_error'
  | 'malformed_json'
  | 'wrong_id';

export interface RecordedMaximaLookupRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  cookie: string | undefined;
  body: Record<string, unknown> | null;
  rawBody: string;
  timestampMs: number;
}

type MockPersonRole =
  | 'author'
  | 'translator'
  | 'illustrator'
  | 'editor'
  | 'compiler'
  | 'designer'
  | 'commentator'
  | 'abouttheauthor';

const CANONICAL_PERSON_ROLES: readonly MockPersonRole[] = [
  'author',
  'translator',
  'illustrator',
  'editor',
  'compiler',
  'designer',
  'commentator',
  'abouttheauthor',
];

interface MockPerson {
  id: number;
  lastName: string;
  firstName: string;
  middleName: string;
  roles: MockPersonRole[];
  shortDescription?: string;
}

interface MockAuthorSeries {
  id: number;
  name: string;
  parentId?: number;
  authorIds: number[];
  makerIds: number[];
  hasBooks?: boolean;
}

interface MockPublisher {
  id: number;
  name: string;
  shortDescription?: string;
  bookCount: number;
}

interface MockPublisherSeries {
  id: number;
  name: string;
  publishers: Array<{ id: number; name: string; shortDescription?: string }>;
  unset?: boolean;
  text: string;
  hasBooks?: boolean;
}

function buildPersonFullName(p: MockPerson): string {
  return [p.lastName, p.firstName, p.middleName].filter((part) => part.length > 0).join(' ');
}

function buildPersonDisplayName(p: MockPerson): string {
  const firstMiddle = [p.firstName, p.middleName].filter((part) => part.length > 0).join(' ');
  if (p.lastName && firstMiddle) return `${p.lastName}, ${firstMiddle}`;
  return p.lastName || firstMiddle;
}

function normalizeSearch(value: string): string {
  return value.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е');
}

function normalizeCatalogKey(value: string): string {
  return normalizeSearch(value).replace(/[^\p{L}\p{N}]+/gu, '');
}

function rankNormalized4Tier<T extends { id: number; name: string }>(
  items: readonly T[],
  rawQuery: string,
): T[] {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return [...items].sort((a, b) => a.name.localeCompare(b.name, 'ru') || a.id - b.id);
  }
  const qRaw = normalizeSearch(trimmed);
  const qNorm = normalizeCatalogKey(trimmed);

  const scored: Array<{ item: T; tier: number }> = [];
  for (const item of items) {
    const raw = normalizeSearch(item.name);
    const norm = normalizeCatalogKey(item.name);
    let tier = -1;
    if (raw.startsWith(qRaw)) {
      tier = 0;
    } else if (qNorm.length > 0 && norm.startsWith(qNorm)) {
      tier = 1;
    } else if (raw.includes(qRaw)) {
      tier = 2;
    } else if (qNorm.length > 0 && norm.includes(qNorm)) {
      tier = 3;
    }
    if (tier >= 0) {
      scored.push({ item, tier });
    }
  }
  scored.sort(
    (a, b) =>
      a.tier - b.tier || a.item.name.localeCompare(b.item.name, 'ru') || a.item.id - b.item.id,
  );
  return scored.map((entry) => entry.item);
}

function comparePersons(a: MockPerson, b: MockPerson): number {
  const byLast = a.lastName.localeCompare(b.lastName, 'ru');
  if (byLast !== 0) return byLast;
  const byFirst = a.firstName.localeCompare(b.firstName, 'ru');
  if (byFirst !== 0) return byFirst;
  const byMiddle = a.middleName.localeCompare(b.middleName, 'ru');
  if (byMiddle !== 0) return byMiddle;
  return a.id - b.id;
}

function createCatalog() {
  const persons: MockPerson[] = [
    { id: 101, lastName: 'Толстой', firstName: 'Лев', middleName: 'Николаевич', roles: ['author'] },
    {
      id: 102,
      lastName: 'Толстой',
      firstName: 'Алексей',
      middleName: 'Николаевич',
      roles: ['author'],
    },
    { id: 103, lastName: 'Толстой', firstName: 'Лев', middleName: '', roles: ['author'] },
    { id: 104, lastName: 'Ван Гог', firstName: 'Винсент', middleName: '', roles: ['author'] },
    { id: 105, lastName: 'Дубль', firstName: 'Иван', middleName: 'Иванович', roles: ['author'] },
    { id: 106, lastName: 'Дубль', firstName: 'Иван', middleName: 'Иванович', roles: ['author'] },
    {
      id: 107,
      lastName: 'Первомайский',
      firstName: 'Аркадий',
      middleName: 'Петрович',
      roles: ['translator'],
    },
    {
      id: 108,
      lastName: 'Билибин',
      firstName: 'Иван',
      middleName: 'Яковлевич',
      roles: ['illustrator'],
    },
    { id: 109, lastName: 'Редакторов', firstName: 'Сергей', middleName: '', roles: ['editor'] },
    { id: 110, lastName: 'Составителев', firstName: 'Пётр', middleName: '', roles: ['compiler'] },
    { id: 111, lastName: 'Оформителев', firstName: 'Олег', middleName: '', roles: ['designer'] },
    {
      id: 112,
      lastName: 'Комментаторов',
      firstName: 'Денис',
      middleName: '',
      roles: ['commentator'],
    },
    {
      id: 113,
      lastName: 'Биографов',
      firstName: 'Антон',
      middleName: '',
      roles: ['abouttheauthor'],
    },
    { id: 114, lastName: '', firstName: 'Аристотель', middleName: '', roles: ['author'] },
    // Feature 030 role-grouped person fixtures across all 8 roles + linkless ('none') + first-name-only.
    { id: 601, lastName: 'Группиров', firstName: 'Автор', middleName: '', roles: ['author'] },
    {
      id: 602,
      lastName: 'Группиров',
      firstName: 'Универсал',
      middleName: '',
      roles: ['author', 'illustrator', 'editor'],
    },
    {
      id: 603,
      lastName: 'Группиров',
      firstName: 'Переводчик',
      middleName: '',
      roles: ['translator'],
    },
    {
      id: 604,
      lastName: 'Группиров',
      firstName: 'Двухрольный',
      middleName: 'Борисович',
      roles: ['illustrator', 'editor'],
    },
    {
      id: 605,
      lastName: 'Группиров',
      firstName: 'Составитель',
      middleName: '',
      roles: ['compiler'],
    },
    {
      id: 606,
      lastName: 'Группиров',
      firstName: 'Оформитель',
      middleName: '',
      roles: ['designer'],
    },
    {
      id: 607,
      lastName: 'Группиров',
      firstName: 'Комментатор',
      middleName: '',
      roles: ['commentator'],
    },
    {
      id: 608,
      lastName: 'Группиров',
      firstName: 'Биограф',
      middleName: '',
      roles: ['abouttheauthor'],
    },
    { id: 609, lastName: 'Группиров', firstName: 'Безрольный', middleName: '', roles: [] },
    { id: 610, lastName: '', firstName: 'Группомир', middleName: '', roles: ['illustrator'] },
    {
      id: 611,
      lastName: 'Тольковторичный',
      firstName: 'Иллюстратор',
      middleName: '',
      roles: ['illustrator'],
    },
    // Feature 031 short-description fixtures: exact homonyms, empty description, multi-secondary,
    // all 8 roles, 80-char multilingual with internal parentheses, XSS payload, first-name-only.
    {
      id: 801,
      lastName: 'Тезкин',
      firstName: 'Иван',
      middleName: '',
      roles: ['author'],
      shortDescription: 'писатель-фантаст',
    },
    {
      id: 802,
      lastName: 'Тезкин',
      firstName: 'Иван',
      middleName: '',
      roles: ['author'],
      shortDescription: 'историк',
    },
    { id: 803, lastName: 'Тезкин', firstName: 'Пётр', middleName: '', roles: ['author'] },
    {
      id: 804,
      lastName: 'Тезкин',
      firstName: 'Двухрольный',
      middleName: 'Иванович',
      roles: ['illustrator', 'editor'],
      shortDescription: 'художник (США)',
    },
    {
      id: 805,
      lastName: 'Тезкин',
      firstName: 'Переводчик',
      middleName: '',
      roles: ['translator'],
      shortDescription: 'переводчик с английского',
    },
    {
      id: 806,
      lastName: 'Тезкин',
      firstName: 'Составитель',
      middleName: '',
      roles: ['compiler'],
      shortDescription: 'составитель антологий',
    },
    {
      id: 807,
      lastName: 'Тезкин',
      firstName: 'Оформитель',
      middleName: '',
      roles: ['designer'],
      shortDescription: 'дизайнер обложек',
    },
    {
      id: 808,
      lastName: 'Тезкин',
      firstName: 'Комментатор',
      middleName: '',
      roles: ['commentator'],
      shortDescription: 'литературовед',
    },
    {
      id: 809,
      lastName: 'Тезкин',
      firstName: 'Биограф',
      middleName: '',
      roles: ['abouttheauthor'],
      shortDescription: 'биограф XX века',
    },
    {
      id: 810,
      lastName: 'Тезкин',
      firstName: 'Длинноописов',
      middleName: '',
      roles: ['author'],
      shortDescription:
        'российский писатель-фантаст и историк науки (Санкт-Петербург, 1948–2020, мастер)',
    },
    {
      id: 811,
      lastName: 'Тезкин',
      firstName: 'Безопасов',
      middleName: '',
      roles: ['author'],
      shortDescription: '<script>alert("xss")</script> & "quotes"',
    },
    {
      id: 812,
      lastName: '',
      firstName: 'Описамир',
      middleName: '',
      roles: ['author'],
      shortDescription: 'первый-по-имени',
    },
  ];
  for (let i = 1; i <= 35; i += 1) {
    const num = String(i).padStart(2, '0');
    persons.push({
      id: 200 + i,
      lastName: 'Пагинаторов',
      firstName: `Имя${num}`,
      middleName: '',
      roles: ['author'],
    });
  }
  // Multi-page section-spanning fixture: 2 authors + 33 illustrators (page 0 = 2 authors + 28 illustrators,
  // page 1 = remaining 5 illustrators starting inside the dimmed Illustrators section).
  for (let i = 1; i <= 35; i += 1) {
    const num = String(i).padStart(2, '0');
    persons.push({
      id: 700 + i,
      lastName: 'Страничнов',
      firstName: `Человек${num}`,
      middleName: '',
      roles: i <= 2 ? ['author'] : ['illustrator'],
    });
  }
  // Feature 031 multi-page short-description fixture: 2 authors + 33 illustrators spanning 2 pages.
  for (let i = 1; i <= 35; i += 1) {
    const num = String(i).padStart(2, '0');
    persons.push({
      id: 830 + i,
      lastName: 'Листанов',
      firstName: `Персона${num}`,
      middleName: '',
      roles: i <= 2 ? ['author'] : ['illustrator'],
      ...(i % 2 === 1 ? { shortDescription: `описание #${num}` } : {}),
    });
  }

  // Feature 032 exact-30 and 62-item person pagination fixtures.
  for (let i = 1; i <= 30; i += 1) {
    const num = String(i).padStart(2, '0');
    persons.push({
      id: 900 + i,
      lastName: 'Точнотридцатов',
      firstName: `Имя${num}`,
      middleName: '',
      roles: ['author'],
    });
  }
  for (let i = 1; i <= 62; i += 1) {
    const num = String(i).padStart(2, '0');
    persons.push({
      id: 9400 + i,
      lastName: 'Шестьдесятдвов',
      firstName: `Имя${num}`,
      middleName: '',
      roles: ['author'],
    });
  }

  const authorSeries: MockAuthorSeries[] = [
    { id: 301, name: 'Война и мир (цикл)', authorIds: [101], makerIds: [] },
    { id: 302, name: 'Война и мир: Тома', parentId: 301, authorIds: [101], makerIds: [] },
    { id: 303, name: 'Переводы классики', authorIds: [], makerIds: [107] },
    { id: 304, name: 'Библиотека иллюстратора', authorIds: [], makerIds: [108] },
    { id: 305, name: 'Общая серия фантастики', authorIds: [], makerIds: [] },
    { id: 306, name: 'Серия биографа', authorIds: [], makerIds: [113] },
    { id: 307, name: 'Совместная серия', authorIds: [101], makerIds: [107] },
    // Feature 032 Author Series disambiguation, multi-level ancestors, zero-book, normalized & XSS fixtures.
    { id: 3101, name: 'Звёздные войны. Приключения', authorIds: [101], makerIds: [] },
    {
      id: 3102,
      name: 'Звездные войны: становление Империи',
      parentId: 3101,
      authorIds: [101],
      makerIds: [],
    },
    {
      id: 3103,
      name: 'Войны клонов',
      parentId: 3102,
      authorIds: [801, 802, 803, 804, 805],
      makerIds: [],
      hasBooks: true,
    },
    { id: 3104, name: 'Войны клонов', authorIds: [101], makerIds: [], hasBooks: false },
    { id: 3105, name: 'ПустаяУникальная', authorIds: [101], makerIds: [], hasBooks: false },
    {
      id: 3106,
      name: 'ПодсерияБезКниг',
      parentId: 3102,
      authorIds: [101],
      makerIds: [],
      hasBooks: false,
    },
    { id: 3107, name: 'S.T.A.L.K.E.R.', authorIds: [101], makerIds: [] },
    { id: 3108, name: 'Я — вор в законе', authorIds: [101], makerIds: [] },
    { id: 3110, name: 'Корень <script>alert("anc")</script>', authorIds: [101], makerIds: [] },
    { id: 3109, name: 'ОпаснаяСерия', parentId: 3110, authorIds: [811], makerIds: [] },
    { id: 3111, name: 'ОпаснаяСерия', authorIds: [810], makerIds: [] },
    { id: 3112, name: '---ТиреСерия---', authorIds: [101], makerIds: [] },
  ];
  for (let i = 1; i <= 62; i += 1) {
    const num = String(i).padStart(2, '0');
    authorSeries.push({
      id: 3400 + i,
      name: `СерияЛистание ${num}`,
      authorIds: i <= 5 ? [101] : [],
      makerIds: [],
    });
  }

  const publishers: MockPublisher[] = [
    { id: 401, name: 'АСТ', bookCount: 15420 },
    { id: 402, name: 'Эксмо', bookCount: 22105 },
    { id: 403, name: 'Наука', bookCount: 4100 },
    { id: 404, name: 'Наука', bookCount: 85 },
    // Feature 032 publisher shortDescription, normalized, XSS & pagination fixtures.
    { id: 410, name: 'Прогресс', shortDescription: 'Москва', bookCount: 1450 },
    { id: 411, name: 'Прогресс', shortDescription: 'Киев', bookCount: 220 },
    { id: 412, name: 'Прогресс-БезЗаметки', bookCount: 15 },
    {
      id: 413,
      name: 'Harper-Collins',
      shortDescription: 'UK & US <script>alert(1)</script>',
      bookCount: 800,
    },
    {
      id: 414,
      name: '«АСТ-Пресс»',
      shortDescription:
        'российское издательство с длинным описанием (Москва, 1991–2026, учебная книга)',
      bookCount: 95,
    },
    { id: 415, name: '---ТиреИздат---', bookCount: 3 },
  ];
  for (let i = 1; i <= 30; i += 1) {
    const num = String(i).padStart(2, '0');
    publishers.push({ id: 4300 + i, name: `ИздатТочно30 ${num}`, bookCount: i });
  }
  for (let i = 1; i <= 62; i += 1) {
    const num = String(i).padStart(2, '0');
    publishers.push({ id: 4400 + i, name: `ИздатЛистание ${num}`, bookCount: i });
  }

  const publisherSeries: MockPublisherSeries[] = [
    {
      id: 501,
      name: 'Эксклюзивная классика',
      publishers: [{ id: 401, name: 'АСТ' }],
      text: '',
    },
    {
      id: 502,
      name: 'Мировая классика',
      publishers: [],
      text: 'АСТ',
    },
    {
      id: 503,
      name: 'Шедевры прозы',
      publishers: [{ id: 402, name: 'Эксмо' }],
      text: '',
    },
    {
      id: 504,
      name: 'Золотой фонд',
      publishers: [{ id: 401, name: 'АСТ' }],
      text: '',
    },
    {
      id: 505,
      name: 'Золотой фонд',
      publishers: [{ id: 402, name: 'Эксмо' }],
      text: '',
    },
    // Feature 032 Publisher Series disambiguation, linked notes/URLs, legacy ?, unset, 0 books & normalized fixtures.
    {
      id: 5101,
      name: 'Ужастики',
      publishers: [
        { id: 410, name: 'Прогресс', shortDescription: 'Москва' },
        { id: 401, name: 'АСТ' },
      ],
      unset: false,
      text: '',
      hasBooks: true,
    },
    {
      id: 5102,
      name: 'Ужастики',
      publishers: [],
      unset: false,
      text: 'АСТ <script>x</script>',
      hasBooks: false,
    },
    {
      id: 5103,
      name: 'Ужастики',
      publishers: [],
      unset: true,
      text: 'Игнорировать',
      hasBooks: false,
    },
    {
      id: 5104,
      name: 'РедкаяСерия',
      publishers: [{ id: 410, name: 'Прогресс', shortDescription: 'Москва' }],
      unset: false,
      text: '',
      hasBooks: false,
    },
    {
      id: 5105,
      name: 'НаследиеСерия',
      publishers: [],
      unset: false,
      text: 'Росмэн',
      hasBooks: true,
    },
    {
      id: 5106,
      name: 'БезИздателяСерия',
      publishers: [],
      unset: true,
      text: 'СтарыйТекст',
      hasBooks: true,
    },
    {
      id: 5107,
      name: 'S.T.A.L.K.E.R. Издат',
      publishers: [{ id: 401, name: 'АСТ' }],
      unset: false,
      text: '',
      hasBooks: true,
    },
    {
      id: 5108,
      name: '---ТиреИздСерия---',
      publishers: [{ id: 401, name: 'АСТ' }],
      unset: false,
      text: '',
      hasBooks: true,
    },
  ];
  for (let i = 1; i <= 62; i += 1) {
    const num = String(i).padStart(2, '0');
    publisherSeries.push({
      id: 5400 + i,
      name: `ИздСерияЛист ${num}`,
      publishers: i <= 4 ? [{ id: 401, name: 'АСТ' }] : [],
      unset: i > 4,
      text: '',
      hasBooks: true,
    });
  }

  return { persons, authorSeries, publishers, publisherSeries };
}

export class MockMaximaLookupServer {
  private server: Server | null = null;
  private baseUrl_ = '';
  private validToken = 'test-lookup-token-valid';
  private mode: MockMaximaErrorMode = 'ok';
  private retryAfterSeconds = 5;
  private delayMs = 0;
  private legacyFlatPersonSearch = false;
  private omitPersonShortDescription = false;
  private legacyV2Mode = false;
  private readonly requests_: RecordedMaximaLookupRequest[] = [];
  private readonly catalog = createCatalog();

  get baseUrl(): string {
    return this.baseUrl_;
  }

  get requests(): readonly RecordedMaximaLookupRequest[] {
    return this.requests_;
  }

  setValidToken(token: string): void {
    this.validToken = token;
  }

  setMode(mode: MockMaximaErrorMode): void {
    this.mode = mode;
  }

  setRetryAfter(seconds: number): void {
    this.retryAfterSeconds = seconds;
  }

  setDelayMs(ms: number): void {
    this.delayMs = ms;
  }

  /** Simulates an older Lookup v2 server that ignores groupByRole and omits matchedRole/isPrimaryRole. */
  setLegacyFlatPersonSearch(enabled: boolean): void {
    this.legacyFlatPersonSearch = enabled;
  }

  /** Simulates an older Lookup v2 server that omits shortDescription on person search items. */
  setOmitPersonShortDescription(enabled: boolean): void {
    this.omitPersonShortDescription = enabled;
  }

  /** Simulates an older Lookup v2 server omitting all Feature 032 fields (pagination totals, publisher notes, series disambiguation). */
  setLegacyV2Mode(enabled: boolean): void {
    this.legacyV2Mode = enabled;
  }

  resetRequests(): void {
    this.requests_.length = 0;
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl_;
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.baseUrl_ = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
    return this.baseUrl_;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      ...extraHeaders,
    });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(rawBody);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }

    this.requests_.push({
      method: req.method ?? '',
      url: req.url ?? '',
      authorization:
        typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      body: parsed,
      rawBody,
      timestampMs: Date.now(),
    });

    if (this.delayMs > 0) {
      let aborted = false;
      req.once('close', () => {
        aborted = true;
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.delayMs);
        req.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (aborted || res.destroyed) return;
    }

    const reqUrl = new URL(req.url ?? '/', this.baseUrl_);
    if (
      reqUrl.pathname !== '/index.php' ||
      reqUrl.searchParams.get('option') !== 'com_maxlib' ||
      reqUrl.searchParams.get('controller') !== 'lookupv2'
    ) {
      this.sendJson(res, 404, { id: '', code: 'not_found', err: 'Not found' });
      return;
    }

    if (req.method !== 'POST') {
      this.sendJson(res, 405, { id: '', code: 'method_not_allowed', err: 'POST required' });
      return;
    }

    const reqId = typeof parsed?.id === 'string' ? parsed.id : '';

    if (this.mode === 'malformed_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-valid-json');
      return;
    }
    if (this.mode === 'https_required') {
      this.sendJson(res, 403, { id: reqId, code: 'https_required', err: 'HTTPS required' });
      return;
    }
    if (this.mode === 'unauthorized') {
      this.sendJson(res, 401, { id: reqId, code: 'unauthorized', err: 'Missing token' });
      return;
    }
    if (this.mode === 'invalid_token') {
      this.sendJson(res, 401, { id: reqId, code: 'invalid_token', err: 'Invalid token' });
      return;
    }
    if (this.mode === 'account_disabled') {
      this.sendJson(res, 403, { id: reqId, code: 'account_disabled', err: 'Account disabled' });
      return;
    }
    if (this.mode === 'wrong_version') {
      this.sendJson(res, 400, { id: reqId, code: 'wrong_version', err: 'Unsupported version' });
      return;
    }
    if (this.mode === 'rate_limited') {
      this.sendJson(
        res,
        429,
        { id: reqId, code: 'rate_limited', err: 'Too many requests' },
        { 'Retry-After': String(this.retryAfterSeconds) },
      );
      return;
    }
    if (this.mode === 'server_error') {
      this.sendJson(res, 500, { id: reqId, code: 'server_error', err: 'Internal error' });
      return;
    }

    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      this.sendJson(res, 401, { id: reqId, code: 'unauthorized', err: 'Missing Bearer token' });
      return;
    }
    const token = auth.slice('Bearer '.length);
    if (token !== this.validToken) {
      this.sendJson(res, 401, { id: reqId, code: 'invalid_token', err: 'Token not recognized' });
      return;
    }

    if (!parsed) {
      this.sendJson(res, 400, { id: '', code: 'invalid_request', err: 'Invalid JSON body' });
      return;
    }
    if (parsed.version !== '2') {
      this.sendJson(res, 400, { id: reqId, code: 'wrong_version', err: 'Expected version 2' });
      return;
    }

    const replyId = this.mode === 'wrong_id' ? `${reqId}-corrupted` : reqId;
    const task = parsed.task;

    if (task === 'verify') {
      this.sendJson(res, 200, { id: replyId, code: '', err: '' });
      return;
    }

    const role = typeof parsed.role === 'string' ? parsed.role : '';
    const firstRecord =
      typeof parsed.firstRecord === 'number' ? Math.max(0, parsed.firstRecord) : 0;
    const recordsPerSearch =
      typeof parsed.recordsPerSearch === 'number'
        ? Math.min(100, Math.max(1, parsed.recordsPerSearch))
        : 30;

    if (task === 'search') {
      if (CANONICAL_PERSON_ROLES.includes(role as MockPersonRole)) {
        if (parsed.groupByRole !== undefined && typeof parsed.groupByRole !== 'boolean') {
          this.sendJson(res, 400, {
            id: replyId,
            code: 'invalid_request',
            err: 'groupByRole must be a boolean',
          });
          return;
        }
        const primaryRole = role as MockPersonRole;
        const groupByRole = parsed.groupByRole === true && !this.legacyFlatPersonSearch;
        const qLast = normalizeSearch(typeof parsed.lastName === 'string' ? parsed.lastName : '');
        const qFirst = normalizeSearch(
          typeof parsed.firstName === 'string' ? parsed.firstName : '',
        );
        const filtered = this.catalog.persons
          .filter((p) => {
            const pLast = normalizeSearch(p.lastName);
            const pFirst = normalizeSearch(p.firstName);
            if (qLast.length > 0 && !pLast.includes(qLast)) return false;
            if (qFirst.length > 0 && !pFirst.includes(qFirst)) return false;
            return qLast.length > 0 || qFirst.length > 0;
          })
          .sort(comparePersons);

        const toBaseRecord = (p: MockPerson) => {
          const shortDesc =
            !this.omitPersonShortDescription && typeof p.shortDescription === 'string'
              ? p.shortDescription.trim()
              : '';
          return {
            id: p.id,
            lastName: p.lastName,
            firstName: p.firstName,
            middleName: p.middleName,
            fullName: buildPersonFullName(p),
            url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=${p.id}`,
            ...(shortDesc.length > 0 ? { shortDescription: shortDesc } : {}),
          };
        };

        let matched: Array<Record<string, unknown>>;
        if (!groupByRole) {
          matched = filtered.map(toBaseRecord);
        } else {
          const primaryMatches = filtered.filter((p) => p.roles.includes(primaryRole));
          const primaryIds = new Set(primaryMatches.map((p) => p.id));
          matched = primaryMatches.map((p) => ({
            ...toBaseRecord(p),
            matchedRole: primaryRole,
            isPrimaryRole: true,
          }));

          const secondaryOrder: MockPersonRole[] = [];
          if (primaryRole !== 'author') {
            secondaryOrder.push('author');
          }
          for (const candidate of CANONICAL_PERSON_ROLES) {
            if (candidate !== primaryRole && candidate !== 'author') {
              secondaryOrder.push(candidate);
            }
          }
          for (const secRole of secondaryOrder) {
            for (const p of filtered) {
              if (!primaryIds.has(p.id) && p.roles.includes(secRole)) {
                matched.push({
                  ...toBaseRecord(p),
                  matchedRole: secRole,
                  isPrimaryRole: false,
                });
              }
            }
          }
          for (const p of filtered) {
            if (!primaryIds.has(p.id) && p.roles.length === 0) {
              matched.push({
                ...toBaseRecord(p),
                matchedRole: 'none',
                isPrimaryRole: false,
              });
            }
          }
        }
        const page = matched.slice(firstRecord, firstRecord + recordsPerSearch);
        const pagination = this.legacyV2Mode
          ? {}
          : {
              total: matched.length,
              totalPages: matched.length > 0 ? Math.ceil(matched.length / recordsPerSearch) : 0,
              hasMore: firstRecord + page.length < matched.length,
            };
        this.sendJson(res, 200, {
          id: replyId,
          code: '',
          err: '',
          returned: page.length,
          ...pagination,
          items: page,
        });
        return;
      }

      if (role === 'series') {
        const rawQuery = typeof parsed.seriesName === 'string' ? parsed.seriesName : '';
        const narrow = typeof parsed.narrow === 'string' ? parsed.narrow : 'all';
        const excludedId =
          typeof parsed.excludedSeriesId === 'number' ? parsed.excludedSeriesId : null;
        const authorIds = this.resolvePersonIds(parsed.authorIds, parsed.authorNames);
        const makerIds = this.resolvePersonIds(parsed.makerIds, parsed.makerNames);

        const dupCounts = new Map<string, number>();
        for (const s of this.catalog.authorSeries) {
          const key = normalizeCatalogKey(s.name);
          if (key) dupCounts.set(key, (dupCounts.get(key) ?? 0) + 1);
        }

        const eligible = this.catalog.authorSeries.filter((s) => {
          if (excludedId !== null && s.id === excludedId) return false;
          const byAuthors = s.authorIds.some((id) => authorIds.has(id));
          const byMakers =
            s.authorIds.some((id) => makerIds.has(id)) ||
            s.makerIds.some((id) => makerIds.has(id) || authorIds.has(id));
          if (narrow === 'authors' && !byAuthors) return false;
          if (narrow === 'makers' && !byMakers) return false;
          return true;
        });

        const ranked = rankNormalized4Tier(eligible, rawQuery);
        const matched = ranked.map((s) => {
          const byAuthors = s.authorIds.some((id) => authorIds.has(id));
          const byMakers =
            s.authorIds.some((id) => makerIds.has(id)) ||
            s.makerIds.some((id) => makerIds.has(id) || authorIds.has(id));
          const parent =
            s.parentId !== undefined
              ? this.catalog.authorSeries.find((p) => p.id === s.parentId)
              : undefined;
          const base: Record<string, unknown> = {
            id: s.id,
            name: s.name,
            authors: byAuthors,
            makers: byMakers,
            url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibseries&id=${s.id}`,
            ...(parent ? { parent: { id: parent.id, name: parent.name } } : {}),
          };
          if (!this.legacyV2Mode) {
            const normKey = normalizeCatalogKey(s.name);
            const isDuplicateName = normKey.length > 0 && (dupCounts.get(normKey) ?? 0) >= 2;
            const hasBooks = s.hasBooks !== false;
            base.isDuplicateName = isDuplicateName;
            base.hasBooks = hasBooks;

            const ancestors: Array<{ id: number; name: string; url: string }> = [];
            const visited = new Set<number>([s.id]);
            let curParentId = s.parentId;
            while (curParentId !== undefined && !visited.has(curParentId)) {
              visited.add(curParentId);
              const anc = this.catalog.authorSeries.find((cand) => cand.id === curParentId);
              if (!anc) break;
              ancestors.unshift({
                id: anc.id,
                name: anc.name,
                url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibseries&id=${anc.id}`,
              });
              curParentId = anc.parentId;
            }
            if (ancestors.length > 0) {
              base.ancestors = ancestors;
            }

            if (isDuplicateName && hasBooks && s.authorIds.length > 0) {
              const resolvedAuthors = s.authorIds
                .map((aid) => this.catalog.persons.find((p) => p.id === aid))
                .filter((p): p is MockPerson => Boolean(p))
                .sort(comparePersons);
              if (resolvedAuthors.length > 0) {
                base.seriesAuthors = resolvedAuthors.slice(0, 3).map((p) => ({
                  id: p.id,
                  lastName: p.lastName,
                  firstName: p.firstName,
                  middleName: p.middleName,
                  displayName: buildPersonDisplayName(p),
                  ...(p.shortDescription && p.shortDescription.trim().length > 0
                    ? { shortDescription: p.shortDescription.trim() }
                    : {}),
                  url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=${p.id}`,
                }));
                base.totalAuthorCount = resolvedAuthors.length;
              }
            }
          }
          return base;
        });

        const page = matched.slice(firstRecord, firstRecord + recordsPerSearch);
        const pagination = this.legacyV2Mode
          ? {}
          : {
              total: matched.length,
              totalPages: matched.length > 0 ? Math.ceil(matched.length / recordsPerSearch) : 0,
              hasMore: firstRecord + page.length < matched.length,
            };
        this.sendJson(res, 200, {
          id: replyId,
          code: '',
          err: '',
          returned: page.length,
          ...pagination,
          items: page,
        });
        return;
      }

      if (role === 'publisher') {
        const rawQuery = typeof parsed.publisherName === 'string' ? parsed.publisherName : '';
        const ranked =
          rawQuery.trim().length > 0 ? rankNormalized4Tier(this.catalog.publishers, rawQuery) : [];
        const matched = ranked.map((p) => ({
          id: p.id,
          name: p.name,
          ...(!this.legacyV2Mode && p.shortDescription && p.shortDescription.trim().length > 0
            ? { shortDescription: p.shortDescription.trim() }
            : {}),
          bookCount: p.bookCount,
          url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibpublisher&id=${p.id}`,
        }));
        const page = matched.slice(firstRecord, firstRecord + recordsPerSearch);
        const pagination = this.legacyV2Mode
          ? {}
          : {
              total: matched.length,
              totalPages: matched.length > 0 ? Math.ceil(matched.length / recordsPerSearch) : 0,
              hasMore: firstRecord + page.length < matched.length,
            };
        this.sendJson(res, 200, {
          id: replyId,
          code: '',
          err: '',
          returned: page.length,
          ...pagination,
          items: page,
        });
        return;
      }

      if (role === 'publisherseries') {
        const rawQuery = typeof parsed.seriesName === 'string' ? parsed.seriesName : '';
        const restrict = parsed.restrict === true;
        const pubIds = new Set<number>(
          Array.isArray(parsed.publisherIds)
            ? parsed.publisherIds.filter((v): v is number => typeof v === 'number')
            : [],
        );
        const pubNames = new Set<string>(
          Array.isArray(parsed.publisherNames)
            ? parsed.publisherNames
                .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                .map((s) => normalizeSearch(s))
            : [],
        );

        const dupCounts = new Map<string, number>();
        for (const s of this.catalog.publisherSeries) {
          const key = normalizeCatalogKey(s.name);
          if (key) dupCounts.set(key, (dupCounts.get(key) ?? 0) + 1);
        }

        const eligible = this.catalog.publisherSeries.filter((s) => {
          const linked = s.publishers.some(
            (p) => pubIds.has(p.id) || pubNames.has(normalizeSearch(p.name)),
          );
          const nameMatch =
            !linked &&
            !s.unset &&
            s.text.trim().length > 0 &&
            Array.from(pubNames).some((pn) => normalizeSearch(s.text).includes(pn));
          if (restrict && !linked && !nameMatch) return false;
          return true;
        });

        const ranked = rankNormalized4Tier(eligible, rawQuery);
        const matched = ranked.map((s) => {
          const linked = s.publishers.some(
            (p) => pubIds.has(p.id) || pubNames.has(normalizeSearch(p.name)),
          );
          const nameMatch =
            !linked &&
            !s.unset &&
            s.text.trim().length > 0 &&
            Array.from(pubNames).some((pn) => normalizeSearch(s.text).includes(pn));
          const normKey = normalizeCatalogKey(s.name);
          const isDuplicateName = normKey.length > 0 && (dupCounts.get(normKey) ?? 0) >= 2;
          return {
            id: s.id,
            name: s.name,
            publishers: s.publishers.map((p) => ({
              id: p.id,
              name: p.name,
              ...(!this.legacyV2Mode && p.shortDescription && p.shortDescription.trim().length > 0
                ? { shortDescription: p.shortDescription.trim() }
                : {}),
              ...(!this.legacyV2Mode
                ? {
                    url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibpublisher&id=${p.id}`,
                  }
                : {}),
            })),
            ...(!this.legacyV2Mode ? { unset: Boolean(s.unset) } : {}),
            text: s.text,
            linked,
            nameMatch,
            ...(!this.legacyV2Mode ? { isDuplicateName, hasBooks: s.hasBooks !== false } : {}),
            url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibpublisherseries&id=${s.id}`,
          };
        });
        const page = matched.slice(firstRecord, firstRecord + recordsPerSearch);
        const pagination = this.legacyV2Mode
          ? {}
          : {
              total: matched.length,
              totalPages: matched.length > 0 ? Math.ceil(matched.length / recordsPerSearch) : 0,
              hasMore: firstRecord + page.length < matched.length,
            };
        this.sendJson(res, 200, {
          id: replyId,
          code: '',
          err: '',
          returned: page.length,
          ...pagination,
          items: page,
        });
        return;
      }
    }

    if (task === 'exists') {
      if (
        [
          'author',
          'translator',
          'illustrator',
          'editor',
          'compiler',
          'designer',
          'commentator',
          'abouttheauthor',
        ].includes(role)
      ) {
        // Strict case-sensitive and е/ё-sensitive trimmed comparison matching Lookupv2Controller.php.
        const qLast = typeof parsed.lastName === 'string' ? parsed.lastName.trim() : '';
        const qFirst = typeof parsed.firstName === 'string' ? parsed.firstName.trim() : '';
        const qMiddle = typeof parsed.middleName === 'string' ? parsed.middleName.trim() : '';
        const matchedIds = this.catalog.persons
          .filter(
            (p) =>
              p.lastName.trim() === qLast &&
              p.firstName.trim() === qFirst &&
              p.middleName.trim() === qMiddle,
          )
          .map((p) => p.id);
        this.sendJson(res, 200, { id: replyId, code: '', err: '', matchedIds });
        return;
      }

      if (role === 'series') {
        const qName = typeof parsed.seriesName === 'string' ? parsed.seriesName.trim() : '';
        const parentSeriesId =
          typeof parsed.parentSeriesId === 'number' ? parsed.parentSeriesId : undefined;
        const matchedIds = this.catalog.authorSeries
          .filter((s) => {
            if (s.name.trim() !== qName) return false;
            if (parentSeriesId !== undefined) return s.parentId === parentSeriesId;
            return s.parentId === undefined;
          })
          .map((s) => s.id);
        this.sendJson(res, 200, { id: replyId, code: '', err: '', matchedIds });
        return;
      }

      if (role === 'publisher') {
        const qName = typeof parsed.publisherName === 'string' ? parsed.publisherName.trim() : '';
        const items = this.catalog.publishers
          .filter((p) => p.name.trim().toLocaleLowerCase('ru') === qName.toLocaleLowerCase('ru'))
          .map((p) => ({
            id: p.id,
            name: p.name,
            ...(!this.legacyV2Mode && p.shortDescription && p.shortDescription.trim().length > 0
              ? { shortDescription: p.shortDescription.trim() }
              : {}),
            bookCount: p.bookCount,
            url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibpublisher&id=${p.id}`,
          }));
        this.sendJson(res, 200, { id: replyId, code: '', err: '', returned: items.length, items });
        return;
      }

      if (role === 'publisherseries') {
        const qName = typeof parsed.seriesName === 'string' ? parsed.seriesName.trim() : '';
        const pubIds = new Set<number>(
          Array.isArray(parsed.publisherIds)
            ? parsed.publisherIds.filter((v): v is number => typeof v === 'number')
            : [],
        );
        const pubNames = new Set<string>(
          Array.isArray(parsed.publisherNames)
            ? parsed.publisherNames
                .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                .map((s) => normalizeSearch(s))
            : [],
        );
        const dupCounts = new Map<string, number>();
        for (const s of this.catalog.publisherSeries) {
          const key = normalizeCatalogKey(s.name);
          if (key) dupCounts.set(key, (dupCounts.get(key) ?? 0) + 1);
        }
        const items = this.catalog.publisherSeries
          .filter((s) => s.name.trim().toLocaleLowerCase('ru') === qName.toLocaleLowerCase('ru'))
          .map((s) => {
            const linked = s.publishers.some(
              (p) => pubIds.has(p.id) || pubNames.has(normalizeSearch(p.name)),
            );
            const nameMatch =
              !linked &&
              !s.unset &&
              s.text.trim().length > 0 &&
              Array.from(pubNames).some((pn) => normalizeSearch(s.text).includes(pn));
            const normKey = normalizeCatalogKey(s.name);
            const isDuplicateName = normKey.length > 0 && (dupCounts.get(normKey) ?? 0) >= 2;
            return {
              id: s.id,
              name: s.name,
              publishers: s.publishers.map((p) => ({
                id: p.id,
                name: p.name,
                ...(!this.legacyV2Mode && p.shortDescription && p.shortDescription.trim().length > 0
                  ? { shortDescription: p.shortDescription.trim() }
                  : {}),
                ...(!this.legacyV2Mode
                  ? {
                      url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibpublisher&id=${p.id}`,
                    }
                  : {}),
              })),
              ...(!this.legacyV2Mode ? { unset: Boolean(s.unset) } : {}),
              text: s.text,
              linked,
              nameMatch,
              ...(!this.legacyV2Mode ? { isDuplicateName, hasBooks: s.hasBooks !== false } : {}),
              url: `${this.baseUrl_}/index.php?option=com_maxlib&view=maxlibpublisherseries&id=${s.id}`,
            };
          });
        this.sendJson(res, 200, { id: replyId, code: '', err: '', returned: items.length, items });
        return;
      }
    }

    this.sendJson(res, 400, { id: replyId, code: 'invalid_request', err: 'Unsupported task/role' });
  }

  private resolvePersonIds(rawIds: unknown, rawNames: unknown): Set<number> {
    const ids = new Set<number>();
    if (Array.isArray(rawIds)) {
      for (const v of rawIds) {
        if (typeof v === 'number' && v > 0) ids.add(v);
      }
    }
    if (Array.isArray(rawNames)) {
      for (const entry of rawNames) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const l = normalizeSearch(typeof e.lastName === 'string' ? e.lastName : '');
        const f = normalizeSearch(typeof e.firstName === 'string' ? e.firstName : '');
        const m = normalizeSearch(typeof e.middleName === 'string' ? e.middleName : '');
        for (const p of this.catalog.persons) {
          if (
            normalizeSearch(p.lastName) === l &&
            normalizeSearch(p.firstName) === f &&
            (m.length === 0 || normalizeSearch(p.middleName) === m)
          ) {
            ids.add(p.id);
          }
        }
      }
    }
    return ids;
  }
}
