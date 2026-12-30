/**
 * Vitest UI tests for Description view Maxima Library Lookup Service v2 autocomplete, paging,
 * tabbed narrowing, blur exact-match confirmation, advisory disambiguation, stale-response
 * discard, run-lock dismissal, and 429 cooldown suppression (feature 021, T022, T027, T042).
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { AppServicesContext, createAppServices } from '@/app/services';
import { changeLanguage, initI18n } from '@/i18n';
import type { Document } from '@/model/document';
import { actions, createAppStore } from '@/model/store';
import type {
  MaximaAuthorSeriesItem,
  MaximaLookupExistsParams,
  MaximaLookupExistsResult,
  MaximaLookupSearchParams,
  MaximaLookupSearchResult,
  MaximaPersonItem,
  MaximaPublisherItem,
  MaximaPublisherSeriesItem,
} from '@/rpc/types';
import { DescriptionView } from '@/views/description/DescriptionView';
import { MaximaLookupDropdown } from '@/views/description/MaximaLookupDropdown';
import { emptyTitleInfo } from '@/views/description/model';

import { fakeDocument, fakeRpc } from './features/testUtils';
import { defaultSettings } from './settings/fixtures';

beforeAll(() => {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }),
  });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  });
  document.elementFromPoint = () => null;
});

afterEach(() => {
  vi.useRealTimers();
});

async function mountDescription(options: {
  enabled: boolean;
  document?: Document;
  onSearch?: (
    params: MaximaLookupSearchParams,
  ) => Promise<MaximaLookupSearchResult> | MaximaLookupSearchResult;
  onExists?: (
    params: MaximaLookupExistsParams,
  ) => Promise<MaximaLookupExistsResult> | MaximaLookupExistsResult;
}) {
  await initI18n({ language: 'en' });
  await changeLanguage('en');

  const searchCalls: MaximaLookupSearchParams[] = [];
  const existsCalls: MaximaLookupExistsParams[] = [];
  const openedUrls: string[] = [];
  const rpc = fakeRpc({
    'doc.position': {},
    'binary.list': [],
    'resources.genres': { entries: [], groups: [] },
    'resources.languages': { groups: [] },
    'app.openUrl': (raw: unknown) => {
      const p = raw as { url?: string };
      if (p?.url) openedUrls.push(p.url);
      return {};
    },
    'maximaLookup.search': (raw: unknown) => {
      const p = raw as MaximaLookupSearchParams;
      searchCalls.push(p);
      return options.onSearch
        ? options.onSearch(p)
        : ({
            ok: true,
            page: p.page,
            hasMore: false,
            items: [],
          } satisfies MaximaLookupSearchResult);
    },
    'maximaLookup.exists': (raw: unknown) => {
      const p = raw as MaximaLookupExistsParams;
      existsCalls.push(p);
      return options.onExists
        ? options.onExists(p)
        : ({ ok: true, kind: 'person', matchedIds: [] } satisfies MaximaLookupExistsResult);
    },
  });

  const store = createAppStore();
  const settings = defaultSettings();
  settings.maximaLibrary = {
    enabled: options.enabled,
    domain: 'https://maxima-library.com',
    verifiedFingerprint: options.enabled ? 'a'.repeat(64) : '',
  };
  actions.setConnection(store, 'connected');
  actions.setSettings(store, settings);

  const doc = options.document ?? fakeDocument();
  actions.setDocument(store, doc);
  const services = createAppServices({ store, rpc: rpc.client, platform: 'linux' });

  const view = render(
    <AppServicesContext.Provider value={services}>
      <DescriptionView />
    </AppServicesContext.Provider>,
  );
  // Flush async genre/language catalog loads from DescriptionView mount so tests run without act warnings.
  await act(async () => {
    await Promise.resolve();
  });

  return { store, services, rpc, searchCalls, existsCalls, openedUrls, view };
}

describe('Description view Maxima Library lookup (T022, T027, T042)', () => {
  it('stays completely silent with zero UI or network requests when disabled or on file open', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      { lastName: 'Толстой', firstName: 'Лев', middleName: '', homePages: [], emails: [] },
    ];
    doc.description.customInfo = [{ infoType: 'mlauthorid', text: '101 Толстой Лев' }];

    const { searchCalls, existsCalls } = await mountDescription({ enabled: false, document: doc });
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    vi.useFakeTimers();
    fireEvent.change(screen.getByTestId('description-author-0-last'), {
      target: { value: 'Толст' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(searchCalls).toHaveLength(0);
    expect(existsCalls).toHaveLength(0);
    expect(screen.queryByTestId('description-author-0-lookup-dropdown')).toBeNull();
  });

  it('restores confirmed badges locally on open with 0 network calls and ignores srcTitleInfo & documentInfo', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      { lastName: 'Толстой', firstName: 'Лев', middleName: '', homePages: [], emails: [] },
    ];
    doc.description.srcTitleInfo = emptyTitleInfo();
    doc.description.srcTitleInfo.authors = [
      { lastName: 'Original', firstName: 'Author', middleName: '', homePages: [], emails: [] },
    ];
    doc.description.documentInfo.authors = [
      { lastName: 'Doc', firstName: 'Maker', middleName: '', homePages: [], emails: [] },
    ];
    doc.description.customInfo = [{ infoType: 'mlauthorid', text: '101 Толстой Лев' }];

    const { searchCalls, existsCalls } = await mountDescription({ enabled: true, document: doc });
    expect(searchCalls).toHaveLength(0);
    expect(existsCalls).toHaveLength(0);
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#101');
    expect(screen.getByTestId('description-author-0-lookup-site-link')).toBeInTheDocument();

    // Typing in srcTitleInfo and documentInfo authors sends zero requests.
    vi.useFakeTimers();
    fireEvent.change(screen.getByTestId('description-sti-author-0-last'), {
      target: { value: 'Tolstoy' },
    });
    fireEvent.change(screen.getByTestId('description-doc-author-0-last'), {
      target: { value: 'Tolstoy' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(searchCalls).toHaveLength(0);
    expect(existsCalls).toHaveLength(0);
  });

  it('debounces person search by 1000 ms, allows first-name-only search, pages, picks clearing middleName, handles blur exists, and withdraws on edit', async () => {
    const personItemsPage0: MaximaPersonItem[] = [
      {
        id: 101,
        lastName: 'Толстой',
        firstName: 'Лев',
        middleName: '',
        fullName: 'Толстой Лев',
        url: 'https://maxima-library.com/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=101',
      },
    ];
    const personItemsPage1: MaximaPersonItem[] = [
      {
        id: 102,
        lastName: 'Толстой',
        firstName: 'Алексей',
        middleName: 'Николаевич',
        fullName: 'Толстой Алексей Николаевич',
        url: 'https://maxima-library.com/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=102',
      },
    ];

    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      {
        lastName: '',
        firstName: '',
        middleName: 'OldMiddle',
        nickname: 'LevNick',
        homePages: [],
        emails: [],
      },
    ];

    const { store, searchCalls, existsCalls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'person') {
          return {
            ok: true,
            page: p.page,
            hasMore: p.page === 0,
            items: p.page === 0 ? personItemsPage0 : personItemsPage1,
          };
        }
        return { ok: true, page: 0, hasMore: false, items: [] };
      },
      onExists: (p) => {
        if (
          p.kind === 'person' &&
          p.lastName === 'Толстой' &&
          p.firstName === 'Лев' &&
          p.middleName === ''
        ) {
          return { ok: true, kind: 'person', matchedIds: [101] };
        }
        return { ok: true, kind: 'person', matchedIds: [101, 102] }; // ambiguous -> stay unconfirmed
      },
    });

    vi.useFakeTimers();

    // First-name-only search (min 2 chars, empty lastName).
    const firstInput = screen.getByTestId('description-author-0-first');
    fireEvent.change(firstInput, { target: { value: 'Л' } });
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    expect(searchCalls).toHaveLength(0);

    fireEvent.change(firstInput, { target: { value: 'Ле' } });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(searchCalls).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toMatchObject({
      kind: 'person',
      role: 'author',
      lastName: '',
      firstName: 'Ле',
      page: 0,
      pageSize: 30,
    });

    // Next page -> page 1, Prev -> page 0.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[1]).toMatchObject({ page: 1 });
    expect(screen.getByTestId('description-author-0-lookup-item-102')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-prev'));
    });
    expect(screen.getByTestId('description-author-0-lookup-item-101')).toBeInTheDocument();

    // Pick item 101: fills all 3 parts (explicitly clearing OldMiddle), preserves nickname, binds mlauthorid.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-item-101'));
    });
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Толстой');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Лев');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('');
    expect(screen.getByTestId('description-author-0-nickname')).toHaveValue('LevNick');
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#101');
    expect(store.getState().document!.description.customInfo).toContainEqual({
      infoType: 'mlauthorid',
      text: '101 Толстой Лев',
    });

    // Editing nickname preserves confirmation.
    fireEvent.change(screen.getByTestId('description-author-0-nickname'), {
      target: { value: 'NewNick' },
    });
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toBeInTheDocument();

    // Editing lastName withdraws confirmation; blur with ambiguous match stays unconfirmed.
    fireEvent.change(screen.getByTestId('description-author-0-last'), {
      target: { value: 'Толстой2' },
    });
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();
    await act(async () => {
      fireEvent.blur(screen.getByTestId('description-author-0-last'));
    });
    expect(existsCalls).toHaveLength(1);
    expect(existsCalls[0]).toEqual({
      kind: 'person',
      role: 'author',
      lastName: 'Толстой2',
      firstName: 'Лев',
      middleName: '',
    });
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    // Exact unique match on blur auto-confirms and binds mlauthorid.
    fireEvent.change(screen.getByTestId('description-author-0-last'), {
      target: { value: 'Толстой' },
    });
    await act(async () => {
      fireEvent.blur(screen.getByTestId('description-author-0-last'));
    });
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#101');

    // Focus/click reopens dropdown, and activating runLock dismisses it immediately.
    await act(async () => {
      fireEvent.focus(screen.getByTestId('description-author-0-last'));
    });
    expect(screen.getByTestId('description-author-0-lookup-dropdown')).toBeInTheDocument();
    act(() => {
      actions.setRunLock(store, { kind: 'script', label: 'test', startedAt: Date.now() });
    });
    expect(screen.queryByTestId('description-author-0-lookup-dropdown')).toBeNull();
  });

  it('discards stale out-of-order person search responses', async () => {
    let resolveFirst!: (val: MaximaLookupSearchResult) => void;
    let resolveSecond!: (val: MaximaLookupSearchResult) => void;
    let callNum = 0;

    const { searchCalls } = await mountDescription({
      enabled: true,
      onSearch: () => {
        callNum += 1;
        return new Promise((resolve) => {
          if (callNum === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        });
      },
    });

    vi.useFakeTimers();
    const lastInput = screen.getByTestId('description-author-0-last');
    fireEvent.change(lastInput, { target: { value: 'Пу' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls).toHaveLength(1);

    fireEvent.change(lastInput, { target: { value: 'Пуш' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls).toHaveLength(2);

    // Second resolves first with ID 222, then stale first resolves with ID 111 -> 222 wins.
    await act(async () => {
      resolveSecond({
        ok: true,
        page: 0,
        hasMore: false,
        items: [
          {
            id: 222,
            lastName: 'Пушкин',
            firstName: 'Александр',
            middleName: '',
            fullName: 'Пушкин Александр',
            url: 'https://maxima-library.com/p/222',
          },
        ],
      });
    });
    expect(screen.getByTestId('description-author-0-lookup-item-222')).toBeInTheDocument();

    await act(async () => {
      resolveFirst({
        ok: true,
        page: 0,
        hasMore: false,
        items: [
          {
            id: 111,
            lastName: 'Пугачёв',
            firstName: 'Емельян',
            middleName: '',
            fullName: 'Пугачёв Емельян',
            url: 'https://maxima-library.com/p/111',
          },
        ],
      });
    });
    expect(screen.getByTestId('description-author-0-lookup-item-222')).toBeInTheDocument();
    expect(screen.queryByTestId('description-author-0-lookup-item-111')).toBeNull();
  });

  it('implements 3-tab Author Series parity (excluding aboutTheAuthor from Makers, empty-box browse, marks, nested excludedSeriesId/parentSeriesId, focus jump to number)', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      { lastName: 'Стругацкий', firstName: 'Аркадий', middleName: '', homePages: [], emails: [] },
    ];
    // aboutTheAuthor alone should NOT enable Makers' series tab!
    doc.description.customInfo = [
      { infoType: 'mlauthorid', text: '101 Стругацкий Аркадий' },
      { infoType: 'mlabouttheauthor', text: 'Критик_Иван_' },
    ];
    doc.description.titleInfo.sequences = [{ name: '', children: [] }];

    const authorSeriesItems: MaximaAuthorSeriesItem[] = [
      {
        id: 301,
        name: 'Мир Полдня',
        authors: true,
        makers: true, // authors must outrank makers!
        url: 'https://maxima-library.com/index.php?option=com_maxlib&view=maxlibseries&id=301',
      },
      {
        id: 302,
        name: 'Полдень, XXII век',
        authors: false,
        makers: true,
        parent: { id: 301, name: 'Мир Полдня' },
        url: 'https://maxima-library.com/index.php?option=com_maxlib&view=maxlibseries&id=302',
      },
    ];

    const { searchCalls, existsCalls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'authorSeries') {
          return { ok: true, page: 0, hasMore: false, items: authorSeriesItems };
        }
        return { ok: true, page: 0, hasMore: false, items: [] };
      },
      onExists: (p) => {
        if (
          p.kind === 'authorSeries' &&
          p.parentSeriesId === 301 &&
          p.seriesName === 'Полдень, XXII век'
        ) {
          return { ok: true, kind: 'authorSeries', matchedIds: [302] };
        }
        return { ok: true, kind: 'authorSeries', matchedIds: [] };
      },
    });

    // Focus empty Author Series input: shows local "Type to search..." on All with 0 network calls,
    // and only All + Authors' series tabs (aboutTheAuthor excluded from Makers!).
    const seqInput = screen.getByTestId('description-sequence-0-name');
    await act(async () => {
      fireEvent.focus(seqInput);
    });
    expect(searchCalls).toHaveLength(0);
    expect(screen.getByTestId('description-sequence-0-lookup-type-prompt')).toBeInTheDocument();
    expect(screen.getByTestId('description-sequence-0-lookup-tab-all')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByTestId('description-sequence-0-lookup-tab-authors')).toBeInTheDocument();
    expect(screen.queryByTestId('description-sequence-0-lookup-tab-makers')).toBeNull();

    // Clicking Authors' series tab queries with empty seriesName and narrow: 'authors'.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-lookup-tab-authors'));
    });
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toMatchObject({
      kind: 'authorSeries',
      seriesName: '',
      narrow: 'authors',
      authorIds: [101],
    });

    // Verify authors outranks makers on item 301, makers mark + subseries subtitle on item 302.
    expect(screen.getByTestId('description-sequence-0-lookup-item-301')).toHaveAttribute(
      'data-highlight',
      'authors',
    );
    const subItem = screen.getByTestId('description-sequence-0-lookup-item-302');
    expect(subItem).toHaveAttribute('data-highlight', 'makers');
    expect(subItem).toHaveTextContent('(Subseries in Мир Полдня)');

    // Picking item 301 binds mlseriesid, resets tab on close, and moves focus to number input!
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-lookup-item-301'));
    });
    expect(screen.getByTestId('description-sequence-0-lookup-confirmed')).toHaveTextContent('#301');
    expect(document.activeElement).toBe(screen.getByTestId('description-sequence-0-number'));

    // Add nested child series: search sends excludedSeriesId: 301 and blur exists sends parentSeriesId: 301.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-add-nested'));
    });
    vi.useFakeTimers();
    const childInput = screen.getByTestId('description-sequence-0-0-name');
    fireEvent.change(childInput, { target: { value: 'Полдень, XXII век' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls[1]).toMatchObject({
      kind: 'authorSeries',
      excludedSeriesId: 301,
    });
    await act(async () => {
      fireEvent.blur(childInput);
    });
    expect(existsCalls[0]).toEqual({
      kind: 'authorSeries',
      seriesName: 'Полдень, XXII век',
      parentSeriesId: 301,
    });
    expect(screen.getByTestId('description-sequence-0-0-lookup-confirmed')).toHaveTextContent(
      '#302',
    );
  });

  it('implements Publisher (400 ms, bookCount, advisory multi-match) and 2-tab Publisher Series parity (linked/nameMatch, publisher-prioritized blur exists)', async () => {
    const doc = fakeDocument();
    doc.description.publishInfo = { sequences: [{ name: '', children: [] }] };

    const publisherHomonyms: MaximaPublisherItem[] = [
      { id: 401, name: 'АСТ', bookCount: 1500, url: 'https://maxima-library.com/pub/401' },
      { id: 403, name: 'АСТ', bookCount: 42, url: 'https://maxima-library.com/pub/403' },
    ];
    const pubSeriesItems: MaximaPublisherSeriesItem[] = [
      {
        id: 501,
        name: 'Классика',
        publishers: [{ id: 401, name: 'АСТ' }],
        text: '',
        linked: true,
        nameMatch: false,
        url: 'https://maxima-library.com/ps/501',
      },
      {
        id: 502,
        name: 'Классика',
        publishers: [],
        text: 'АСТ (неофициально)',
        linked: false,
        nameMatch: true,
        url: 'https://maxima-library.com/ps/502',
      },
    ];

    const { store, searchCalls, existsCalls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'publisher') {
          return { ok: true, page: 0, hasMore: false, items: publisherHomonyms };
        }
        if (p.kind === 'publisherSeries') {
          return { ok: true, page: 0, hasMore: false, items: pubSeriesItems };
        }
        return { ok: true, page: 0, hasMore: false, items: [] };
      },
      onExists: (p) => {
        if (p.kind === 'publisher') {
          return { ok: true, kind: 'publisher', items: publisherHomonyms };
        }
        if (p.kind === 'publisherSeries') {
          return { ok: true, kind: 'publisherSeries', items: pubSeriesItems };
        }
        return { ok: true, kind: 'person', matchedIds: [] };
      },
    });

    vi.useFakeTimers();

    // Publisher 400 ms debounce + bookCount.
    const pubInput = screen.getByTestId('description-publish-publisher');
    fireEvent.change(pubInput, { target: { value: 'АСТ' } });
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(searchCalls).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(searchCalls).toHaveLength(1);
    expect(screen.getByTestId('description-publish-publisher-lookup-item-401')).toHaveTextContent(
      'Books: 1500',
    );

    // Blur without picking -> multi-match advisory disambiguation prompt & unresolved badge.
    await act(async () => {
      fireEvent.blur(pubInput);
    });
    expect(
      screen.getByTestId('description-publish-publisher-lookup-unresolved'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('description-publish-publisher-lookup-disambiguation'),
    ).toBeInTheDocument();

    // Pick #401 -> confirmed in ephemeral session, zero <custom-info> added!
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-publish-publisher-lookup-item-401'));
    });
    expect(screen.getByTestId('description-publish-publisher-lookup-confirmed')).toHaveTextContent(
      '#401',
    );
    expect(store.getState().document!.description.customInfo).toHaveLength(0);

    // Publisher Series: empty-box focus shows All + By publisher tabs with 0 network calls.
    const psInput = screen.getByTestId('description-publish-sequence-0-name');
    await act(async () => {
      fireEvent.focus(psInput);
    });
    expect(searchCalls).toHaveLength(1);
    expect(
      screen.getByTestId('description-publish-sequence-0-lookup-type-prompt'),
    ).toBeInTheDocument();

    // Click By publisher -> sends restrict: true, publisherIds: [401], shows green linked & yellow nameMatch.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-publish-sequence-0-lookup-tab-publisher'));
    });
    expect(searchCalls[1]).toMatchObject({
      kind: 'publisherSeries',
      seriesName: '',
      restrict: true,
      publisherIds: [401],
      publisherNames: ['АСТ'],
    });
    expect(screen.getByTestId('description-publish-sequence-0-lookup-item-501')).toHaveAttribute(
      'data-highlight',
      'linked',
    );
    expect(screen.getByTestId('description-publish-sequence-0-lookup-item-502')).toHaveAttribute(
      'data-highlight',
      'nameMatch',
    );

    // Blur exact-match on "Классика" prioritizes the single linked match #501 over unlinked #502.
    fireEvent.change(psInput, { target: { value: 'Классика' } });
    await act(async () => {
      fireEvent.blur(psInput);
    });
    expect(existsCalls[existsCalls.length - 1]).toMatchObject({
      kind: 'publisherSeries',
      seriesName: 'Классика',
      publisherIds: [401],
    });
    expect(screen.getByTestId('description-publish-sequence-0-lookup-confirmed')).toHaveTextContent(
      '#501',
    );
    expect(store.getState().document!.description.customInfo).toHaveLength(0);
  });

  it('suppresses outbound calls during 429 Retry-After cooldown and displays a non-intrusive banner', async () => {
    let returnRateLimit = true;
    const { searchCalls } = await mountDescription({
      enabled: true,
      onSearch: () => {
        if (returnRateLimit) {
          return {
            ok: false,
            code: 'rate_limited',
            message: 'Too many requests',
            retryAfterSeconds: 3,
          };
        }
        return {
          ok: true,
          page: 0,
          hasMore: false,
          items: [
            {
              id: 101,
              lastName: 'Толстой',
              firstName: 'Лев',
              middleName: '',
              fullName: 'Толстой Лев',
              url: 'https://maxima-library.com/p/101',
            },
          ],
        };
      },
    });

    vi.useFakeTimers();
    const lastInput = screen.getByTestId('description-author-0-last');
    fireEvent.change(lastInput, { target: { value: 'Тол' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls).toHaveLength(1);
    const banner = screen.getByTestId('description-maxima-banner');
    expect(banner).toHaveAttribute('data-code', 'rate_limited');
    expect(within(banner).getByTestId('description-maxima-banner-retry')).toBeDisabled();

    // Typing again during 3 s cooldown must send ZERO outbound requests.
    fireEvent.change(lastInput, { target: { value: 'Толс' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls).toHaveLength(1);

    // After cooldown expires, Retry enables and lookup resumes cleanly.
    returnRateLimit = false;
    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    expect(within(banner).getByTestId('description-maxima-banner-retry')).toBeEnabled();
    await act(async () => {
      fireEvent.click(within(banner).getByTestId('description-maxima-banner-retry'));
    });
    expect(searchCalls).toHaveLength(2);
    expect(screen.queryByTestId('description-maxima-banner')).toBeNull();
  });

  it('sends groupByRole: true across all 8 Title info roles, renders primary-first normal rows and dimmed secondary dividers in order, handles zero-primary starts, and discards stale replies on role switch (feature 030 US1)', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      { lastName: '', firstName: '', middleName: '', homePages: [], emails: [] },
    ];
    doc.description.titleInfo.translators = [
      { lastName: '', firstName: '', middleName: '', homePages: [], emails: [] },
    ];

    let holdNext = false;
    let releaseHeld!: (res: MaximaLookupSearchResult) => void;

    const { searchCalls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind !== 'person') return { ok: true, page: 0, hasMore: false, items: [] };
        if (holdNext) {
          holdNext = false;
          return new Promise<MaximaLookupSearchResult>((resolve) => {
            releaseHeld = resolve;
          });
        }
        if (p.lastName === 'ТолькоВтор') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            items: [
              {
                id: 611,
                lastName: 'ТолькоВтор',
                firstName: 'Иван',
                middleName: '',
                fullName: 'ТолькоВтор Иван',
                url: 'https://maxima-library.com/p/611',
                matchedRole: 'illustrator',
                isPrimaryRole: false,
              },
            ],
          };
        }
        if (p.role === 'author') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            items: [
              {
                id: 601,
                lastName: 'Группиров',
                firstName: 'Автор',
                middleName: '',
                fullName: 'Группиров Автор',
                url: 'https://maxima-library.com/p/601',
                matchedRole: 'author',
                isPrimaryRole: true,
              },
              {
                id: 602,
                lastName: 'Группиров',
                firstName: 'Универсал',
                middleName: '',
                fullName: 'Группиров Универсал',
                url: 'https://maxima-library.com/p/602',
                matchedRole: 'author',
                isPrimaryRole: true,
              },
              {
                id: 604,
                lastName: 'Группиров',
                firstName: 'Двухрольный',
                middleName: 'Борисович',
                fullName: 'Группиров Двухрольный Борисович',
                url: 'https://maxima-library.com/p/604',
                matchedRole: 'illustrator',
                isPrimaryRole: false,
              },
              {
                id: 604,
                lastName: 'Группиров',
                firstName: 'Двухрольный',
                middleName: 'Борисович',
                fullName: 'Группиров Двухрольный Борисович',
                url: 'https://maxima-library.com/p/604',
                matchedRole: 'editor',
                isPrimaryRole: false,
              },
              {
                id: 609,
                lastName: 'Группиров',
                firstName: 'Безрольный',
                middleName: '',
                fullName: 'Группиров Безрольный',
                url: 'https://maxima-library.com/p/609',
                matchedRole: 'none',
                isPrimaryRole: false,
              },
            ],
          };
        }
        return {
          ok: true,
          page: 0,
          hasMore: false,
          items: [
            {
              id: 700,
              lastName: 'Группиров',
              firstName: p.role,
              middleName: '',
              fullName: `Группиров ${p.role}`,
              url: 'https://maxima-library.com/p/700',
              matchedRole: p.role,
              isPrimaryRole: true,
            },
            {
              id: 601,
              lastName: 'Группиров',
              firstName: 'Автор',
              middleName: '',
              fullName: 'Группиров Автор',
              url: 'https://maxima-library.com/p/601',
              matchedRole: 'author',
              isPrimaryRole: false,
            },
          ],
        };
      },
    });

    vi.useFakeTimers();

    // 1. Author search sends groupByRole: true, renders primary rows without header, then dimmed dividers + rows.
    const authorLast = screen.getByTestId('description-author-0-last');
    fireEvent.change(authorLast, { target: { value: 'Групп' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls[0]).toMatchObject({ kind: 'person', role: 'author', groupByRole: true });

    const list = screen.getByTestId('description-author-0-lookup-list');
    const children = Array.from(list.children);
    expect(children.map((el) => el.getAttribute('data-testid'))).toEqual([
      'description-author-0-lookup-item-601',
      'description-author-0-lookup-item-602',
      'description-author-0-lookup-divider-illustrator',
      'description-author-0-lookup-item-604',
      'description-author-0-lookup-divider-editor',
      'description-author-0-lookup-item-604',
      'description-author-0-lookup-divider-none',
      'description-author-0-lookup-item-609',
    ]);
    // Primary rows normal, secondary rows dimmed; empty roles (e.g. translator, compiler) omitted.
    expect(screen.getByTestId('description-author-0-lookup-item-601')).toHaveAttribute(
      'data-dimmed',
      'false',
    );
    expect(screen.queryByTestId('description-author-0-lookup-divider-author')).toBeNull();
    expect(screen.queryByTestId('description-author-0-lookup-divider-translator')).toBeNull();
    expect(screen.getByTestId('description-author-0-lookup-divider-illustrator')).toHaveTextContent(
      'Illustrators',
    );
    expect(screen.getByTestId('description-author-0-lookup-divider-editor')).toHaveTextContent(
      'Editors',
    );
    expect(screen.getByTestId('description-author-0-lookup-divider-none')).toHaveTextContent(
      'No role yet',
    );
    // Dual-role primary+secondary person #602 appears once; multi-secondary #604 appears twice.
    expect(screen.getAllByTestId('description-author-0-lookup-item-602')).toHaveLength(1);
    expect(screen.getAllByTestId('description-author-0-lookup-item-604')).toHaveLength(2);

    // 2. Zero primary matches: dropdown begins immediately with dimmed section divider at index 0.
    fireEvent.change(authorLast, { target: { value: 'ТолькоВтор' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const zeroPrimaryChildren = Array.from(
      screen.getByTestId('description-author-0-lookup-list').children,
    );
    expect(zeroPrimaryChildren[0]).toHaveAttribute(
      'data-testid',
      'description-author-0-lookup-divider-illustrator',
    );
    expect(zeroPrimaryChildren[1]).toHaveAttribute(
      'data-testid',
      'description-author-0-lookup-item-611',
    );
    expect(zeroPrimaryChildren[1]).toHaveAttribute('data-dimmed', 'true');

    // 3. First-name-only search sends groupByRole: true identically.
    fireEvent.change(authorLast, { target: { value: '' } });
    fireEvent.change(screen.getByTestId('description-author-0-first'), {
      target: { value: 'Группомир' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls[searchCalls.length - 1]).toMatchObject({
      kind: 'person',
      role: 'author',
      lastName: '',
      firstName: 'Группомир',
      groupByRole: true,
    });

    // 4. Translator + all 6 Other persons roles send groupByRole: true and show Authors first among secondary sections.
    fireEvent.change(screen.getByTestId('description-translator-0-last'), {
      target: { value: 'Групп' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls[searchCalls.length - 1]).toMatchObject({
      kind: 'person',
      role: 'translator',
      groupByRole: true,
    });
    expect(screen.getByTestId('description-translator-0-lookup-divider-author')).toHaveTextContent(
      'Authors',
    );

    fireEvent.click(screen.getByTestId('description-role-add'));
    const roleSelect = screen.getByTestId('description-role-0-role');
    const roleLast = screen.getByTestId('description-role-0-last');
    const sixRoles: Array<[string, string]> = [
      ['illustrator', 'illustrator'],
      ['editor', 'editor'],
      ['compiler', 'compiler'],
      ['designer', 'designer'],
      ['commentator', 'commentator'],
      ['aboutTheAuthor', 'abouttheauthor'],
    ];
    for (const [uiRole, lookupRole] of sixRoles) {
      fireEvent.change(roleSelect, { target: { value: uiRole } });
      fireEvent.change(roleLast, { target: { value: `Гр_${lookupRole}` } });
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(searchCalls[searchCalls.length - 1]).toMatchObject({
        kind: 'person',
        role: lookupRole,
        groupByRole: true,
      });
      expect(screen.getByTestId('description-role-0-lookup-divider-author')).toHaveTextContent(
        'Authors',
      );
    }

    // 5. Role switch mid-flight closes dropdown and discards stale reply for previous role.
    fireEvent.change(roleSelect, { target: { value: 'illustrator' } });
    holdNext = true;
    fireEvent.change(roleLast, { target: { value: 'Группиров' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-role-0-lookup-dropdown')).toBeInTheDocument();

    fireEvent.change(roleSelect, { target: { value: 'editor' } });
    expect(screen.queryByTestId('description-role-0-lookup-dropdown')).toBeNull();

    await act(async () => {
      releaseHeld({
        ok: true,
        page: 0,
        hasMore: false,
        items: [
          {
            id: 999,
            lastName: 'Устаревший',
            firstName: 'Иллюстратор',
            middleName: '',
            fullName: 'Устаревший Иллюстратор',
            url: 'https://maxima-library.com/p/999',
            matchedRole: 'illustrator',
            isPrimaryRole: true,
          },
        ],
      });
    });
    expect(screen.queryByTestId('description-role-0-lookup-dropdown')).toBeNull();
  });

  it('skips dividers on keyboard navigation, ignores divider clicks, picks either repeated multi-secondary appearance with atomic Undo/Redo, opens external links on dimmed rows, and auto-confirms multi-secondary blur exists (feature 030 US2)', async () => {
    const groupedItems: MaximaPersonItem[] = [
      {
        id: 601,
        lastName: 'Группиров',
        firstName: 'Автор',
        middleName: '',
        fullName: 'Группиров Автор',
        url: 'https://maxima-library.com/p/601',
        matchedRole: 'author',
        isPrimaryRole: true,
      },
      {
        id: 604,
        lastName: 'Группиров',
        firstName: 'Двухрольный',
        middleName: 'Борисович',
        fullName: 'Группиров Двухрольный Борисович',
        url: 'https://maxima-library.com/p/604',
        matchedRole: 'illustrator',
        isPrimaryRole: false,
      },
      {
        id: 604,
        lastName: 'Группиров',
        firstName: 'Двухрольный',
        middleName: 'Борисович',
        fullName: 'Группиров Двухрольный Борисович',
        url: 'https://maxima-library.com/p/604',
        matchedRole: 'editor',
        isPrimaryRole: false,
      },
      {
        id: 609,
        lastName: 'Группиров',
        firstName: 'Безрольный',
        middleName: '',
        fullName: 'Группиров Безрольный',
        url: 'https://maxima-library.com/p/609',
        matchedRole: 'none',
        isPrimaryRole: false,
      },
    ];

    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollSpy,
    });

    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      {
        lastName: '',
        firstName: 'СтароеИмя',
        middleName: 'СтароеОтчество',
        homePages: [],
        emails: [],
      },
    ];

    const { store, services, existsCalls, openedUrls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: () => ({ ok: true, page: 0, hasMore: false, items: groupedItems }),
      onExists: (p) => {
        if (
          p.kind === 'person' &&
          p.lastName === 'Группиров' &&
          p.firstName === 'Двухрольный' &&
          p.middleName === 'Борисович'
        ) {
          return { ok: true, kind: 'person', matchedIds: [604] };
        }
        return { ok: true, kind: 'person', matchedIds: [] };
      },
    });

    vi.useFakeTimers();
    const lastInput = screen.getByTestId('description-author-0-last');
    fireEvent.change(lastInput, { target: { value: 'Групп' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const list = screen.getByTestId('description-author-0-lookup-list');
    const primaryRow = list.querySelector('[data-item-index="0"]') as HTMLElement;
    const repeatedIllusRow = list.querySelector(
      '[data-testid="description-author-0-lookup-item-604"][data-section-role="illustrator"]',
    ) as HTMLElement;
    const repeatedEditorRow = list.querySelector(
      '[data-testid="description-author-0-lookup-item-604"][data-section-role="editor"]',
    ) as HTMLElement;
    const noneRow = list.querySelector(
      '[data-testid="description-author-0-lookup-item-609"][data-section-role="none"]',
    ) as HTMLElement;
    const divider = screen.getByTestId('description-author-0-lookup-divider-illustrator');

    expect(primaryRow).toHaveAttribute('aria-selected', 'true');
    expect(repeatedIllusRow).toHaveAttribute('aria-selected', 'false');
    expect(repeatedEditorRow).toHaveAttribute('aria-selected', 'false');

    // Hovering the already-active row must NOT suppress the next keyboard scrollIntoView (T020 regression).
    scrollSpy.mockClear();
    fireEvent.mouseEnter(primaryRow);
    expect(scrollSpy).not.toHaveBeenCalled();

    // Clicking a divider does nothing and keeps dropdown open.
    fireEvent.mouseDown(divider);
    fireEvent.click(divider);
    expect(screen.getByTestId('description-author-0-lookup-dropdown')).toBeInTheDocument();
    expect(lastInput).toHaveValue('Групп');

    // Clicking ExternalLink on a dimmed secondary entry opens URL without picking or closing dropdown.
    const secondaryLink = within(repeatedIllusRow).getByTestId(
      'description-author-0-lookup-item-link-604',
    );
    fireEvent.click(secondaryLink);
    expect(openedUrls).toEqual(['https://maxima-library.com/p/604']);
    expect(screen.getByTestId('description-author-0-lookup-dropdown')).toBeInTheDocument();
    expect(lastInput).toHaveValue('Групп');

    // Keyboard ArrowDown steps 0 -> 1 (illustrator #604) -> 2 (editor #604), skipping dividers and scrolling each step!
    fireEvent.keyDown(lastInput, { key: 'ArrowDown' });
    expect(repeatedIllusRow).toHaveAttribute('aria-selected', 'true');
    expect(repeatedEditorRow).toHaveAttribute('aria-selected', 'false');
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(lastInput, { key: 'ArrowDown' });
    expect(repeatedIllusRow).toHaveAttribute('aria-selected', 'false');
    expect(repeatedEditorRow).toHaveAttribute('aria-selected', 'true');
    expect(scrollSpy).toHaveBeenCalledTimes(2);

    // ArrowUp steps backward across dividers (2 -> 1 -> 0 -> wraps to 3 'none' #609).
    fireEvent.keyDown(lastInput, { key: 'ArrowUp' });
    expect(repeatedIllusRow).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(lastInput, { key: 'ArrowUp' });
    expect(primaryRow).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(lastInput, { key: 'ArrowUp' });
    expect(noneRow).toHaveAttribute('aria-selected', 'true');
    expect(scrollSpy).toHaveBeenCalledTimes(5);

    // Mouse hover highlights independently without calling scrollIntoView.
    scrollSpy.mockClear();
    fireEvent.mouseEnter(repeatedIllusRow, { clientX: 240, clientY: 180 });
    expect(repeatedIllusRow).toHaveAttribute('aria-selected', 'true');
    expect(repeatedEditorRow).toHaveAttribute('aria-selected', 'false');
    expect(scrollSpy).not.toHaveBeenCalled();

    // Stationary cursor mouseenter fired by scroll or layout shift must NOT steal keyboard highlight.
    fireEvent.keyDown(lastInput, { key: 'ArrowDown' });
    expect(repeatedEditorRow).toHaveAttribute('aria-selected', 'true');
    fireEvent.mouseEnter(primaryRow, { clientX: 240, clientY: 180 });
    expect(repeatedEditorRow).toHaveAttribute('aria-selected', 'true');
    expect(primaryRow).toHaveAttribute('aria-selected', 'false');
    // Genuine pointer movement to new coordinates highlights the hovered row immediately.
    fireEvent.mouseMove(repeatedIllusRow, { clientX: 245, clientY: 182 });
    expect(repeatedIllusRow).toHaveAttribute('aria-selected', 'true');

    // Escape closes dropdown cleanly without modifying fields; focus reopens it.
    fireEvent.keyDown(lastInput, { key: 'Escape' });
    expect(screen.queryByTestId('description-author-0-lookup-dropdown')).toBeNull();
    expect(lastInput).toHaveValue('Групп');

    await act(async () => {
      fireEvent.focus(lastInput);
    });
    expect(screen.getByTestId('description-author-0-lookup-dropdown')).toBeInTheDocument();

    // Pick a dimmed 'none' secondary entry (#609, empty middleName) and confirm existing middleName is cleared!
    const reopenedList = screen.getByTestId('description-author-0-lookup-list');
    fireEvent.click(
      reopenedList.querySelector(
        '[data-testid="description-author-0-lookup-item-609"][data-section-role="none"]',
      ) as HTMLElement,
    );
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Группиров');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Безрольный');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('');
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#609');

    // Undo reverts #609 pick in one step (restoring СтароеОтчество and removing mlauthorid).
    act(() => {
      expect(services.undo.undo()).toBe(true);
    });
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Групп');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('СтароеИмя');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('СтароеОтчество');
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    // Reopen and pick the FIRST repeated appearance (illustrator #604).
    await act(async () => {
      fireEvent.focus(lastInput);
    });
    fireEvent.click(
      screen
        .getByTestId('description-author-0-lookup-list')
        .querySelector(
          '[data-testid="description-author-0-lookup-item-604"][data-section-role="illustrator"]',
        ) as HTMLElement,
    );
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#604');
    expect(store.getState().document!.description.customInfo).toContainEqual({
      infoType: 'mlauthorid',
      text: '604 Группиров Двухрольный Борисович',
    });

    // Undo back to 'Групп', reopen, and pick the SECOND repeated appearance (editor #604) via keyboard Enter,
    // verifying single-step Undo and Redo revert/restore all 3 name parts + mlauthorid together.
    act(() => {
      expect(services.undo.undo()).toBe(true);
    });
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    await act(async () => {
      fireEvent.focus(lastInput);
    });
    fireEvent.keyDown(lastInput, { key: 'ArrowDown' });
    fireEvent.keyDown(lastInput, { key: 'ArrowDown' });
    fireEvent.keyDown(lastInput, { key: 'Enter' });

    expect(screen.queryByTestId('description-author-0-lookup-dropdown')).toBeNull();
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Группиров');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Двухрольный');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('Борисович');
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#604');
    expect(store.getState().document!.description.customInfo).toContainEqual({
      infoType: 'mlauthorid',
      text: '604 Группиров Двухрольный Борисович',
    });

    act(() => {
      expect(services.undo.undo()).toBe(true);
    });
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Групп');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('СтароеИмя');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('СтароеОтчество');
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    act(() => {
      expect(services.undo.redo()).toBe(true);
    });
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Группиров');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Двухрольный');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('Борисович');
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#604');

    // Blur exact-match validation after editing & restoring exact full name auto-confirms #604 with no groupByRole.
    fireEvent.change(lastInput, { target: { value: 'Группиров_' } });
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();
    fireEvent.change(lastInput, { target: { value: 'Группиров' } });
    await act(async () => {
      fireEvent.blur(lastInput);
    });
    expect(existsCalls).toHaveLength(1);
    expect(existsCalls[0]).toEqual({
      kind: 'person',
      role: 'author',
      lastName: 'Группиров',
      firstName: 'Двухрольный',
      middleName: 'Борисович',
    });
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#604');
  });

  it('paginates 30 person rows across section splits with continued top divider on page 2, localizes all 9 role labels across en/ru/uk with safe unknown fallback, and supports legacy flat v2 servers (feature 030 US3)', async () => {
    const page0Items: MaximaPersonItem[] = [
      {
        id: 701,
        lastName: 'Страничнов',
        firstName: 'Человек01',
        middleName: '',
        fullName: 'Страничнов Человек01',
        url: 'https://maxima-library.com/p/701',
        matchedRole: 'author',
        isPrimaryRole: true,
      },
      {
        id: 702,
        lastName: 'Страничнов',
        firstName: 'Человек02',
        middleName: '',
        fullName: 'Страничнов Человек02',
        url: 'https://maxima-library.com/p/702',
        matchedRole: 'author',
        isPrimaryRole: true,
      },
      ...Array.from({ length: 28 }, (_, i) => ({
        id: 703 + i,
        lastName: 'Страничнов',
        firstName: `Человек${String(i + 3).padStart(2, '0')}`,
        middleName: '',
        fullName: `Страничнов Человек${String(i + 3).padStart(2, '0')}`,
        url: `https://maxima-library.com/p/${703 + i}`,
        matchedRole: 'illustrator' as const,
        isPrimaryRole: false,
      })),
    ];
    const page1Items: MaximaPersonItem[] = Array.from({ length: 5 }, (_, i) => ({
      id: 731 + i,
      lastName: 'Страничнов',
      firstName: `Человек${String(i + 31).padStart(2, '0')}`,
      middleName: '',
      fullName: `Страничнов Человек${String(i + 31).padStart(2, '0')}`,
      url: `https://maxima-library.com/p/${731 + i}`,
      matchedRole: 'illustrator' as const,
      isPrimaryRole: false,
    }));

    const allRoleItems: MaximaPersonItem[] = [
      ...[
        'author',
        'translator',
        'illustrator',
        'editor',
        'compiler',
        'designer',
        'commentator',
        'abouttheauthor',
        'none',
        '  proofreader  ',
      ].map((slug, idx) => ({
        id: 800 + idx,
        lastName: 'Роль',
        firstName: slug.trim(),
        middleName: '',
        fullName: `Роль ${slug.trim()}`,
        url: `https://maxima-library.com/p/${800 + idx}`,
        matchedRole: slug,
        isPrimaryRole: false,
      })),
      // Secondary item with empty/whitespace-only matchedRole stays dimmed without emitting an empty divider (T022).
      {
        id: 899,
        lastName: 'Роль',
        firstName: 'Пустая',
        middleName: '',
        fullName: 'Роль Пустая',
        url: 'https://maxima-library.com/p/899',
        matchedRole: '   ',
        isPrimaryRole: false,
      },
    ];

    const legacyFlatItems: MaximaPersonItem[] = [
      {
        id: 901,
        lastName: 'Старый',
        firstName: 'Сервер',
        middleName: '',
        fullName: 'Старый Сервер',
        url: 'https://maxima-library.com/p/901',
      },
    ];

    await mountDescription({
      enabled: true,
      onSearch: (p) => {
        if (p.kind !== 'person') return { ok: true, page: 0, hasMore: false, items: [] };
        if (p.lastName === 'Страничнов') {
          return {
            ok: true,
            page: p.page,
            hasMore: p.page === 0,
            items: p.page === 0 ? page0Items : page1Items,
          };
        }
        if (p.lastName === 'ВсеРоли') {
          return { ok: true, page: 0, hasMore: false, items: allRoleItems };
        }
        return { ok: true, page: 0, hasMore: false, items: legacyFlatItems };
      },
    });

    vi.useFakeTimers();
    const lastInput = screen.getByTestId('description-author-0-last');

    // 1. Multi-page section split: page 0 renders 30 options + 1 divider; page 1 starts with continued divider + 5 options.
    fireEvent.change(lastInput, { target: { value: 'Страничнов' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const page0List = screen.getByTestId('description-author-0-lookup-list');
    expect(page0List.querySelectorAll('[role="option"]')).toHaveLength(30);
    expect(page0List.querySelectorAll('[role="presentation"]')).toHaveLength(1);
    expect(screen.getByTestId('description-author-0-lookup-next')).toBeEnabled();

    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    const page1List = screen.getByTestId('description-author-0-lookup-list');
    expect(page1List.children[0]).toHaveAttribute(
      'data-testid',
      'description-author-0-lookup-divider-illustrator',
    );
    expect(page1List.querySelectorAll('[role="option"]')).toHaveLength(5);
    expect(screen.getByTestId('description-author-0-lookup-next')).toBeDisabled();

    // Previous page returns cleanly to page 0 with 2 primary authors + divider + 28 illustrators (T022).
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-prev'));
    });
    const backPage0List = screen.getByTestId('description-author-0-lookup-list');
    expect(backPage0List.querySelectorAll('[role="option"]')).toHaveLength(30);
    expect(backPage0List.children[0]).toHaveAttribute(
      'data-testid',
      'description-author-0-lookup-item-701',
    );
    expect(backPage0List.children[2]).toHaveAttribute(
      'data-testid',
      'description-author-0-lookup-divider-illustrator',
    );

    // 2. All 9 localized labels in en, ru, uk + trimmed raw fallback for '  proofreader  ' + no empty divider for '   '.
    fireEvent.change(lastInput, { target: { value: 'ВсеРоли' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const allRolesList = screen.getByTestId('description-author-0-lookup-list');
    expect(allRolesList.querySelectorAll('[role="presentation"]')).toHaveLength(10);
    const blankRoleRow = screen.getByTestId('description-author-0-lookup-item-899');
    expect(blankRoleRow).toHaveAttribute('data-dimmed', 'true');
    expect(blankRoleRow).toHaveAttribute('data-section-role', '');
    const expectedByLang: Record<'en' | 'ru' | 'uk', Record<string, string>> = {
      en: {
        author: 'Authors',
        translator: 'Translators',
        illustrator: 'Illustrators',
        editor: 'Editors',
        compiler: 'Compilers',
        designer: 'Designers',
        commentator: 'Commentators',
        abouttheauthor: 'About the author',
        none: 'No role yet',
        proofreader: 'proofreader',
      },
      ru: {
        author: 'Авторы',
        translator: 'Переводчики',
        illustrator: 'Иллюстраторы',
        editor: 'Редакторы',
        compiler: 'Составители',
        designer: 'Оформители',
        commentator: 'Комментаторы',
        abouttheauthor: 'Написано об авторе',
        none: 'Без роли',
        proofreader: 'proofreader',
      },
      uk: {
        author: 'Автори',
        translator: 'Перекладачі',
        illustrator: 'Ілюстратори',
        editor: 'Редактори',
        compiler: 'Упорядники',
        designer: 'Оформлювачі',
        commentator: 'Коментатори',
        abouttheauthor: 'Написано про автора',
        none: 'Без ролі',
        proofreader: 'proofreader',
      },
    };
    for (const lang of ['en', 'ru', 'uk'] as const) {
      await act(async () => {
        await changeLanguage(lang);
      });
      for (const [slug, label] of Object.entries(expectedByLang[lang])) {
        expect(screen.getByTestId(`description-author-0-lookup-divider-${slug}`)).toHaveTextContent(
          label,
        );
      }
    }
    await act(async () => {
      await changeLanguage('en');
    });

    // 3. Legacy flat v2 server response without matchedRole/isPrimaryRole renders cleanly with 0 dividers.
    fireEvent.change(lastInput, { target: { value: 'Старый' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const legacyList = screen.getByTestId('description-author-0-lookup-list');
    expect(legacyList.querySelectorAll('[role="presentation"]')).toHaveLength(0);
    expect(screen.getByTestId('description-author-0-lookup-item-901')).toHaveAttribute(
      'data-dimmed',
      'false',
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-item-901'));
    });
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#901');
  });
});

describe('Person short description display in Maxima Library autocomplete (feature 031)', () => {
  it('US1: renders dimmed inline (short description) across all 8 Title info roles, picks cleanly on click/Enter with Undo/Redo, keeps confirmed row and FB2 clean, handles empty/non-string, Site link, divider/role-switch, ambiguous blur, and non-person/Document/Source silence', async () => {
    vi.useFakeTimers();

    const makeAllRoleItems = (primaryRole: string): MaximaPersonItem[] => {
      const items: MaximaPersonItem[] = [
        {
          id: 801,
          lastName: 'Тезкин',
          firstName: 'Иван',
          middleName: '',
          fullName: 'Тезкин Иван',
          url: 'https://www.maxima-library.com/a/801',
          shortDescription: '  писатель-фантаст  ',
          matchedRole: primaryRole,
          isPrimaryRole: true,
        },
        {
          id: 802,
          lastName: 'Тезкин',
          firstName: 'Иван',
          middleName: '',
          fullName: 'Тезкин Иван',
          url: 'https://www.maxima-library.com/a/802',
          shortDescription: 'историк',
          matchedRole: primaryRole,
          isPrimaryRole: true,
        },
        {
          id: 803,
          lastName: 'Тезкин',
          firstName: 'Пустой',
          middleName: '',
          fullName: 'Тезкин Пустой',
          url: 'https://www.maxima-library.com/a/803',
          shortDescription: '',
          matchedRole: primaryRole,
          isPrimaryRole: true,
        },
        {
          id: 813,
          lastName: 'Тезкин',
          firstName: 'Пробел',
          middleName: '',
          fullName: 'Тезкин Пробел',
          url: 'https://www.maxima-library.com/a/813',
          shortDescription: '   ',
          matchedRole: primaryRole,
          isPrimaryRole: true,
        },
        {
          id: 814,
          lastName: 'Тезкин',
          firstName: 'БезОписания',
          middleName: '',
          fullName: 'Тезкин БезОписания',
          url: 'https://www.maxima-library.com/a/814',
          matchedRole: primaryRole,
          isPrimaryRole: true,
        },
        {
          id: 815,
          lastName: 'Тезкин',
          firstName: 'НеСтрока',
          middleName: '',
          fullName: 'Тезкин НеСтрока',
          url: 'https://www.maxima-library.com/a/815',
          shortDescription: 42 as unknown as string,
          matchedRole: primaryRole,
          isPrimaryRole: true,
        },
        {
          id: 804,
          lastName: 'Тезкин',
          firstName: 'Двухрольный',
          middleName: 'Иванович',
          fullName: 'Тезкин Двухрольный Иванович',
          url: 'https://www.maxima-library.com/a/804',
          shortDescription: 'художник (США)',
          matchedRole: primaryRole === 'illustrator' ? 'author' : 'illustrator',
          isPrimaryRole: false,
        },
        {
          id: 804,
          lastName: 'Тезкин',
          firstName: 'Двухрольный',
          middleName: 'Иванович',
          fullName: 'Тезкин Двухрольный Иванович',
          url: 'https://www.maxima-library.com/a/804',
          shortDescription: 'художник (США)',
          matchedRole: primaryRole === 'editor' ? 'translator' : 'editor',
          isPrimaryRole: false,
        },
      ];
      return items;
    };

    const doc = fakeDocument();
    doc.description.srcTitleInfo = emptyTitleInfo();
    doc.description.srcTitleInfo.authors = [
      { lastName: 'Original', firstName: 'Author', middleName: '', homePages: [], emails: [] },
    ];
    doc.description.documentInfo.authors = [
      { lastName: 'Doc', firstName: 'Maker', middleName: '', homePages: [], emails: [] },
    ];

    const { store, services, searchCalls, existsCalls, openedUrls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (params) => {
        if (params.kind === 'person') {
          if (params.firstName === 'Описамир') {
            return {
              ok: true,
              page: 0,
              hasMore: false,
              items: [
                {
                  id: 812,
                  lastName: '',
                  firstName: 'Описамир',
                  middleName: '',
                  fullName: 'Описамир',
                  url: 'https://www.maxima-library.com/a/812',
                  shortDescription: 'первый-по-имени',
                  matchedRole: 'author',
                  isPrimaryRole: true,
                },
              ],
            };
          }
          return {
            ok: true,
            page: params.page,
            hasMore: false,
            items: makeAllRoleItems(params.role),
          };
        }
        if (params.kind === 'authorSeries') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            items: [
              {
                id: 301,
                name: 'Тестовая серия',
                authors: false,
                makers: false,
                url: 'https://www.maxima-library.com/s/301',
              },
            ],
          };
        }
        if (params.kind === 'publisher') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            items: [
              {
                id: 401,
                name: 'Издат',
                bookCount: 10,
                url: 'https://www.maxima-library.com/p/401',
              },
            ],
          };
        }
        return {
          ok: true,
          page: 0,
          hasMore: false,
          items: [
            {
              id: 501,
              name: 'Серия издательства',
              publishers: [],
              text: '',
              linked: false,
              nameMatch: false,
              url: 'https://www.maxima-library.com/ps/501',
            },
          ],
        };
      },
      onExists: (params) => {
        if (
          params.kind === 'person' &&
          params.lastName === 'Тезкин' &&
          params.firstName === 'Иван'
        ) {
          return { ok: true, kind: 'person', matchedIds: [801, 802] };
        }
        return { ok: true, kind: 'person', matchedIds: [] };
      },
    });

    // 1. Authors: homonyms, inline slot order (title -> short-desc -> id), empty/whitespace/omitted/non-string omission,
    // repeated multi-secondary appearances, Site link click without dismissal, divider click no-op.
    const authorLast = screen.getByTestId('description-author-0-last');
    fireEvent.change(authorLast, { target: { value: 'Тезкин' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const row801 = screen.getByTestId('description-author-0-lookup-item-801');
    const shortDesc801 = within(row801).getByTestId(
      'description-author-0-lookup-item-short-desc-801',
    );
    expect(shortDesc801).toHaveTextContent('(писатель-фантаст)');
    expect(shortDesc801.textContent).toBe(' (писатель-фантаст)');
    const mainChildren = Array.from(row801.querySelector('.mfbe-ml-item-main')!.children).map(
      (el) => el.className,
    );
    expect(mainChildren).toEqual([
      'mfbe-ml-item-title',
      'mfbe-ml-item-short-desc',
      'mfbe-ml-item-id',
    ]);

    const row802 = screen.getByTestId('description-author-0-lookup-item-802');
    expect(
      within(row802).getByTestId('description-author-0-lookup-item-short-desc-802').textContent,
    ).toBe(' (историк)');

    // Empty, whitespace-only, omitted, and non-string shortDescription render ZERO short-desc spans or '()'.
    for (const id of [803, 813, 814, 815]) {
      const row = screen.getByTestId(`description-author-0-lookup-item-${id}`);
      expect(row.querySelector('.mfbe-ml-item-short-desc')).toBeNull();
      expect(row.textContent).not.toContain('()');
    }

    // Both repeated dimmed secondary appearances of #804 render '(художник (США))'.
    const repeated804 = screen.getAllByTestId('description-author-0-lookup-item-804');
    expect(repeated804).toHaveLength(2);
    for (const rep of repeated804) {
      expect(rep).toHaveAttribute('data-dimmed', 'true');
      expect(
        within(rep).getByTestId('description-author-0-lookup-item-short-desc-804').textContent,
      ).toBe(' (художник (США))');
    }

    // Divider click is a no-op keeping the dropdown open; Site link opens external URL without picking/dismissing.
    fireEvent.click(screen.getByTestId('description-author-0-lookup-divider-illustrator'));
    expect(screen.getByTestId('description-author-0-lookup-dropdown')).toBeInTheDocument();
    fireEvent.click(within(row801).getByTestId('description-author-0-lookup-item-link-801'));
    expect(openedUrls).toEqual(['https://www.maxima-library.com/a/801']);
    expect(screen.getByTestId('description-author-0-lookup-dropdown')).toBeInTheDocument();
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    // Direct click on dimmed '(писатель-фантаст)' picks #801 cleanly; confirmed row & FB2 custom-info stay clean;
    // single-step Undo/Redo reverts and restores both name inputs and identity badge.
    await act(async () => {
      fireEvent.click(shortDesc801);
    });
    expect(screen.queryByTestId('description-author-0-lookup-dropdown')).toBeNull();
    expect(screen.getByTestId('description-author-0-last')).toHaveValue('Тезкин');
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Иван');
    expect(screen.getByTestId('description-author-0-middle')).toHaveValue('');
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#801');
    const authorRowEl = screen.getByTestId('description-author-0');
    expect(authorRowEl.querySelector('.mfbe-ml-item-short-desc')).toBeNull();
    expect(authorRowEl.textContent).not.toContain('писатель-фантаст');
    const customInfos = store.getState().document!.description.customInfo;
    expect(JSON.stringify(customInfos)).not.toContain('писатель-фантаст');
    expect(customInfos).toContainEqual({ infoType: 'mlauthorid', text: '801 Тезкин Иван' });

    act(() => {
      expect(services.undo.undo()).toBe(true);
    });
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Ivan');
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();
    act(() => {
      expect(services.undo.redo()).toBe(true);
    });
    expect(screen.getByTestId('description-author-0-first')).toHaveValue('Иван');
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#801');

    // Keyboard ArrowDown + Enter picks #802 ('историк') cleanly, also leaving confirmed row & FB2 clean.
    fireEvent.click(authorLast);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.keyDown(authorLast, { key: 'ArrowDown' });
    await act(async () => {
      fireEvent.keyDown(authorLast, { key: 'Enter' });
    });
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#802');
    expect(screen.getByTestId('description-author-0').textContent).not.toContain('историк');

    // Ambiguous exact-name homonym blur ('Тезкин Иван' -> matchedIds: [801, 802]) does NOT auto-confirm.
    fireEvent.change(authorLast, { target: { value: 'Тезкин ' } });
    fireEvent.change(authorLast, { target: { value: 'Тезкин' } });
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();
    await act(async () => {
      fireEvent.blur(authorLast);
      await Promise.resolve();
    });
    expect(existsCalls.some((c) => c.kind === 'person' && c.lastName === 'Тезкин')).toBe(true);
    expect(screen.queryByTestId('description-author-0-lookup-confirmed')).toBeNull();

    // First-name-only search ('Описамир') displays '(первый-по-имени)'.
    fireEvent.change(authorLast, { target: { value: '' } });
    fireEvent.change(screen.getByTestId('description-author-0-first'), {
      target: { value: 'Описамир' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-812').textContent).toBe(
      ' (первый-по-имени)',
    );
    fireEvent.click(screen.getByTestId('description-author-0-lookup-close'));

    // 2. Remaining 7 Title info roles (Translator + 6 Other persons roles) + role-switch cancellation.
    fireEvent.click(screen.getByTestId('description-translator-add'));
    fireEvent.change(screen.getByTestId('description-translator-0-last'), {
      target: { value: 'Тезкин' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen.getByTestId('description-translator-0-lookup-item-short-desc-801').textContent,
    ).toBe(' (писатель-фантаст)');
    fireEvent.click(screen.getByTestId('description-translator-0-lookup-close'));

    fireEvent.click(screen.getByTestId('description-role-add'));
    const roleSelect = screen.getByTestId('description-role-0-role');
    const roleLast = screen.getByTestId('description-role-0-last') as HTMLInputElement;
    for (const uiRole of [
      'illustrator',
      'editor',
      'compiler',
      'designer',
      'commentator',
      'aboutTheAuthor',
    ]) {
      fireEvent.change(roleSelect, { target: { value: uiRole } });
      if (roleLast.value === 'Тезкин') {
        await act(async () => {
          fireEvent.click(roleLast);
        });
      } else {
        fireEvent.change(roleLast, { target: { value: 'Тезкин' } });
        await act(async () => {
          vi.advanceTimersByTime(1000);
        });
      }
      expect(screen.getByTestId('description-role-0-lookup-item-short-desc-801').textContent).toBe(
        ' (писатель-фантаст)',
      );
    }
    // Switching role while dropdown with short descriptions is open cancels and closes the dropdown.
    fireEvent.change(roleSelect, { target: { value: 'illustrator' } });
    expect(screen.queryByTestId('description-role-0-lookup-dropdown')).toBeNull();

    // 3. Non-person dropdowns (Author Series, Publisher, Publisher Series) omit .mfbe-ml-item-short-desc.
    fireEvent.click(screen.getByTestId('description-sequence-add'));
    fireEvent.change(screen.getByTestId('description-sequence-0-name'), {
      target: { value: 'Тест' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen
        .getByTestId('description-sequence-0-lookup-dropdown')
        .querySelectorAll('.mfbe-ml-item-short-desc'),
    ).toHaveLength(0);
    fireEvent.click(screen.getByTestId('description-sequence-0-lookup-close'));

    fireEvent.change(screen.getByTestId('description-publish-publisher'), {
      target: { value: 'Издат' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen
        .getByTestId('description-publish-publisher-lookup-dropdown')
        .querySelectorAll('.mfbe-ml-item-short-desc'),
    ).toHaveLength(0);
    fireEvent.click(screen.getByTestId('description-publish-publisher-lookup-close'));

    fireEvent.click(screen.getByTestId('description-publish-sequence-add'));
    fireEvent.change(screen.getByTestId('description-publish-sequence-0-name'), {
      target: { value: 'Серия' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen
        .getByTestId('description-publish-sequence-0-lookup-dropdown')
        .querySelectorAll('.mfbe-ml-item-short-desc'),
    ).toHaveLength(0);
    fireEvent.click(screen.getByTestId('description-publish-sequence-0-lookup-close'));

    // 4. Document info & Source title info stay completely silent (zero lookup requests or dropdowns).
    const beforeDocCount = searchCalls.length;
    fireEvent.change(screen.getByTestId('description-doc-author-0-last'), {
      target: { value: 'Тезкин' },
    });
    fireEvent.change(screen.getByTestId('description-sti-author-0-last'), {
      target: { value: 'Тезкин' },
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(searchCalls.length).toBe(beforeDocCount);
    expect(screen.queryByTestId('description-doc-author-0-lookup-dropdown')).toBeNull();
    expect(screen.queryByTestId('description-sti-author-0-lookup-dropdown')).toBeNull();

    // 5. Direct MaximaLookupDropdown defensive trim: whitespace-only shortDescription renders zero '()'.
    render(
      <MaximaLookupDropdown
        testIdPrefix="direct-test"
        open={true}
        loading={false}
        items={[
          {
            id: 999,
            title: 'Прямой Тест',
            shortDescription: '   ',
            url: '',
            data: null,
          },
          {
            id: 1000,
            title: 'Прямой С Описанием',
            shortDescription: '  trimmed note  ',
            url: '',
            data: null,
          },
        ]}
        activeIndex={0}
        page={0}
        hasMore={false}
        rpc={null}
        onHighlightIndex={() => {}}
        onPick={() => {}}
        onPrevPage={() => {}}
        onNextPage={() => {}}
        onClose={() => {}}
      />,
    );
    const direct999 = screen.getByTestId('direct-test-item-999');
    expect(direct999.querySelector('.mfbe-ml-item-short-desc')).toBeNull();
    expect(direct999.textContent).not.toContain('()');
    expect(screen.getByTestId('direct-test-item-short-desc-1000').textContent).toBe(
      ' (trimmed note)',
    );
  });

  it('US2: escapes XSS payloads, preserves internal parentheses & 80+ char descriptions, paginates Next/Previous with short descriptions, skips dividers with keyboard, and degrades cleanly on legacy servers omitting shortDescription', async () => {
    vi.useFakeTimers();
    const xssPayload = '<script>alert("xss")</script> & "quotes"';
    const longDesc =
      'российский писатель-фантаст и историк науки (Санкт-Петербург, 1948–2020, классик, 95+ символов)';
    const pagedAll: MaximaPersonItem[] = Array.from({ length: 35 }, (_, idx) => {
      const n = idx + 1;
      const num = String(n).padStart(2, '0');
      return {
        id: 830 + n,
        lastName: 'Листанов',
        firstName: `Персона${num}`,
        middleName: '',
        fullName: `Листанов Персона${num}`,
        url: `https://www.maxima-library.com/a/${830 + n}`,
        ...(n % 2 === 1 ? { shortDescription: `описание #${num}` } : {}),
        matchedRole: n <= 2 ? 'author' : 'illustrator',
        isPrimaryRole: n <= 2,
      };
    });

    await mountDescription({
      enabled: true,
      onSearch: (params) => {
        if (params.kind !== 'person') return { ok: true, page: 0, hasMore: false, items: [] };
        if (params.lastName === 'Безопасность') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            items: [
              {
                id: 811,
                lastName: 'Безопасность',
                firstName: 'Тест',
                middleName: '',
                fullName: 'Безопасность Тест',
                url: 'https://www.maxima-library.com/a/811',
                shortDescription: xssPayload,
                matchedRole: 'author',
                isPrimaryRole: true,
              },
              {
                id: 810,
                lastName: 'Безопасность',
                firstName: 'Длинный',
                middleName: '',
                fullName: 'Безопасность Длинный',
                url: 'https://www.maxima-library.com/a/810',
                shortDescription: longDesc,
                matchedRole: 'illustrator',
                isPrimaryRole: false,
              },
            ],
          };
        }
        if (params.lastName === 'Листанов') {
          const start = params.page * 30;
          const slice = pagedAll.slice(start, start + 30);
          return {
            ok: true,
            page: params.page,
            hasMore: start + 30 < pagedAll.length,
            items: slice,
          };
        }
        if (params.lastName === 'СтарыйГрупп') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            items: [
              {
                id: 902,
                lastName: 'СтарыйГрупп',
                firstName: 'Автор',
                middleName: '',
                fullName: 'СтарыйГрупп Автор',
                url: 'https://www.maxima-library.com/a/902',
                matchedRole: 'author',
                isPrimaryRole: true,
              },
            ],
          };
        }
        // Legacy flat v2 server omitting matchedRole, isPrimaryRole, and shortDescription.
        return {
          ok: true,
          page: 0,
          hasMore: false,
          items: [
            {
              id: 903,
              lastName: 'СтарыйПлоский',
              firstName: 'Автор',
              middleName: '',
              fullName: 'СтарыйПлоский Автор',
              url: 'https://www.maxima-library.com/a/903',
            },
          ],
        };
      },
    });

    const authorLast = screen.getByTestId('description-author-0-last');

    // 1. XSS escaping, internal parentheses, 80+ char description, and keyboard divider skip.
    fireEvent.change(authorLast, { target: { value: 'Безопасность' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const list = screen.getByTestId('description-author-0-lookup-list');
    expect(list.querySelectorAll('script')).toHaveLength(0);
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-811').textContent).toBe(
      ` (${xssPayload})`,
    );
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-810').textContent).toBe(
      ` (${longDesc})`,
    );
    // ArrowDown skips the Illustrators divider directly from index 0 (#811) to index 1 (#810), ArrowUp returns to #811, Escape closes.
    expect(screen.getByTestId('description-author-0-lookup-item-811')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.keyDown(authorLast, { key: 'ArrowDown' });
    expect(screen.getByTestId('description-author-0-lookup-item-810')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.keyDown(authorLast, { key: 'ArrowUp' });
    expect(screen.getByTestId('description-author-0-lookup-item-811')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.keyDown(authorLast, { key: 'Escape' });
    expect(screen.queryByTestId('description-author-0-lookup-dropdown')).toBeNull();

    // 2. Multi-page Next -> Previous pagination preserves 30 rows/page & short descriptions on both pages.
    fireEvent.change(authorLast, { target: { value: 'Листанов' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const page0List = screen.getByTestId('description-author-0-lookup-list');
    expect(page0List.querySelectorAll('[role="option"]')).toHaveLength(30);
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-831').textContent).toBe(
      ' (описание #01)',
    );
    expect(
      screen
        .getByTestId('description-author-0-lookup-item-832')
        .querySelector('.mfbe-ml-item-short-desc'),
    ).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    const page1List = screen.getByTestId('description-author-0-lookup-list');
    expect(page1List.children[0]).toHaveAttribute(
      'data-testid',
      'description-author-0-lookup-divider-illustrator',
    );
    expect(page1List.querySelectorAll('[role="option"]')).toHaveLength(5);
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-861').textContent).toBe(
      ' (описание #31)',
    );
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-865').textContent).toBe(
      ' (описание #35)',
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-prev'));
    });
    expect(
      screen.getByTestId('description-author-0-lookup-list').querySelectorAll('[role="option"]'),
    ).toHaveLength(30);
    expect(screen.getByTestId('description-author-0-lookup-item-short-desc-831').textContent).toBe(
      ' (описание #01)',
    );

    // 3. Legacy v2 server omitting shortDescription (grouped mode & flat mode).
    fireEvent.change(authorLast, { target: { value: 'СтарыйГрупп' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen
        .getByTestId('description-author-0-lookup-dropdown')
        .querySelectorAll('.mfbe-ml-item-short-desc'),
    ).toHaveLength(0);
    expect(screen.getByTestId('description-author-0-lookup-item-902').textContent).not.toContain(
      '()',
    );

    fireEvent.change(authorLast, { target: { value: 'СтарыйПлоский' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen
        .getByTestId('description-author-0-lookup-dropdown')
        .querySelectorAll('.mfbe-ml-item-short-desc'),
    ).toHaveLength(0);
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-item-903'));
    });
    expect(screen.getByTestId('description-author-0-lookup-confirmed')).toHaveTextContent('#903');
  });
});

describe('Feature 032: Lookup v2 disambiguation, normalized matching, and uniform pagination', () => {
  it('US1: renders Author Series single-bracket disambiguation (0 books, top-3 clickable authors + [note] + overflow, clickable root->parent ancestors, legacy fallback) across tabs and picks clean name', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      {
        firstName: 'Лев',
        middleName: 'Николаевич',
        lastName: 'Толстой',
        homePages: [],
        emails: [],
      },
    ];
    doc.description.titleInfo.sequences = [{ name: '', children: [] }];
    doc.description.customInfo = [{ infoType: 'mlauthorid', text: '101 Толстой Лев Николаевич' }];

    const seriesItems: MaximaAuthorSeriesItem[] = [
      {
        id: 3101,
        name: 'Уникальная серия',
        authors: true,
        makers: false,
        url: 'https://maxima-library.com/s/3101',
        isDuplicateName: false,
        hasBooks: true,
      },
      {
        id: 3102,
        name: 'Войны клонов',
        authors: false,
        makers: true,
        url: 'https://maxima-library.com/s/3102',
        isDuplicateName: true,
        hasBooks: true,
        ancestors: [
          {
            id: 47096,
            name: 'Звёздные войны. Приключения',
            url: 'https://maxima-library.com/s/47096',
          },
          {
            id: 760,
            name: 'Звездные войны: становление Империи',
            url: 'https://maxima-library.com/s/760',
          },
        ],
        seriesAuthors: [
          {
            id: 1201,
            lastName: 'Зан',
            firstName: 'Тимоти',
            middleName: '',
            displayName: 'Зан, Тимоти',
            shortDescription: 'фантаст',
            url: 'https://maxima-library.com/a/1201',
          },
          {
            id: 1202,
            lastName: 'Лусено',
            firstName: 'Джеймс',
            middleName: '',
            displayName: 'Лусено, Джеймс',
            url: 'https://maxima-library.com/a/1202',
          },
          {
            id: 1203,
            lastName: 'Трэвисс',
            firstName: 'Карен',
            middleName: '',
            displayName: 'Трэвисс, Карен',
            url: 'javascript:alert(1)',
          },
        ],
        totalAuthorCount: 5,
      },
      {
        id: 3103,
        name: 'Войны клонов',
        authors: false,
        makers: false,
        url: 'https://maxima-library.com/s/3103',
        isDuplicateName: true,
        hasBooks: false,
        // Even if server erroneously sends authors on an empty series, UI MUST show 0 books instead.
        seriesAuthors: [
          {
            id: 9999,
            lastName: 'Недолжен',
            firstName: 'Показываться',
            middleName: '',
            displayName: 'Недолжен, Показываться',
            url: 'https://maxima-library.com/a/9999',
          },
        ],
        totalAuthorCount: 1,
      },
      {
        id: 3104,
        name: 'Пустая подсерия',
        authors: false,
        makers: false,
        url: 'https://maxima-library.com/s/3104',
        isDuplicateName: false,
        hasBooks: false,
        ancestors: [
          { id: 47096, name: 'Корень', url: 'https://maxima-library.com/s/47096' },
          { id: 760, name: 'Родитель' },
        ],
      },
      {
        id: 3105,
        name: 'Устаревшая подсерия',
        authors: false,
        makers: false,
        url: 'https://maxima-library.com/s/3105',
        parent: { id: 10, name: 'Старый родитель' },
      },
    ];

    const { store, services, openedUrls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'authorSeries') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            total: seriesItems.length,
            totalPages: 1,
            items: seriesItems,
          };
        }
        return { ok: true, page: 0, hasMore: false, total: 0, totalPages: 0, items: [] };
      },
    });

    vi.useFakeTimers();
    const seqInput = screen.getByTestId('description-sequence-0-name');
    fireEvent.change(seqInput, { target: { value: 'Войны' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    // Unique populated top-level series has no inline disambiguation brackets.
    expect(screen.queryByTestId('description-sequence-0-lookup-item-hint-3101')).toBeNull();

    // Duplicate populated multi-level sub-series combines clickable authors, [note], overflow, and clickable root -> parent chain in ONE bracket.
    const hint3102 = screen.getByTestId('description-sequence-0-lookup-item-hint-3102');
    expect(hint3102.textContent).toBe(
      ' (Зан, Тимоти [фантаст]; Лусено, Джеймс; Трэвисс, Карен; and 2 more; Subseries in Звёздные войны. Приключения → Звездные войны: становление Империи)',
    );
    expect(hint3102.textContent).not.toContain('((');

    // Unsafe javascript: URL on author 1203 renders as plain text, not an <a> link.
    expect(screen.queryByTestId('description-sequence-0-lookup-item-3102-author-1203')).toBeNull();

    // Clicking embedded author link and ancestor link opens app.openUrl without selecting row or closing dropdown.
    fireEvent.click(screen.getByTestId('description-sequence-0-lookup-item-3102-author-1201'));
    fireEvent.click(screen.getByTestId('description-sequence-0-lookup-item-3102-ancestor-47096'));
    expect(openedUrls).toEqual([
      'https://maxima-library.com/a/1201',
      'https://maxima-library.com/s/47096',
    ]);
    expect(screen.getByTestId('description-sequence-0-lookup-dropdown')).toBeInTheDocument();
    expect(seqInput).toHaveValue('Войны');

    // Zero-book duplicate shows (0 books) and never shows authors.
    const hint3103 = screen.getByTestId('description-sequence-0-lookup-item-hint-3103');
    expect(hint3103.textContent).toBe(' (0 books)');
    expect(hint3103.textContent).not.toContain('Недолжен');

    // Zero-book sub-series combines (0 books; Subseries in Корень → Родитель), with missing URL on Родитель as plain text.
    const hint3104 = screen.getByTestId('description-sequence-0-lookup-item-hint-3104');
    expect(hint3104.textContent).toBe(' (0 books; Subseries in Корень → Родитель)');
    expect(
      screen.getByTestId('description-sequence-0-lookup-item-3104-ancestor-47096').tagName,
    ).toBe('A');
    expect(screen.queryByTestId('description-sequence-0-lookup-item-3104-ancestor-760')).toBeNull();

    // Legacy v2 server sending only parent.name falls back cleanly to single-bracket (Subseries in ...).
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-3105').textContent).toBe(
      ' (Subseries in Старый родитель)',
    );

    // Switching to Authors' series tab still displays unified single-bracket hints.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-lookup-tab-authors'));
    });
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-3102')).toBeInTheDocument();

    // Clicking hint text (outside links) selects ONLY the clean series name, binds mlseriesid, focuses volume number, and supports 1-step Undo/Redo.
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-lookup-item-hint-3102'));
    });
    expect(seqInput).toHaveValue('Войны клонов');
    expect(document.activeElement).toBe(screen.getByTestId('description-sequence-0-number'));
    expect(screen.getByTestId('description-sequence-0-lookup-confirmed')).toHaveTextContent(
      '#3102',
    );
    const savedSeqs = store.getState().document?.description.titleInfo.sequences ?? [];
    expect(savedSeqs[0]?.name).toBe('Войны клонов');
    const customInfo = store.getState().document?.description.customInfo ?? [];
    expect(JSON.stringify(customInfo)).not.toContain('Тимоти');
    expect(JSON.stringify(customInfo)).not.toContain('Subseries');

    await act(async () => {
      services.undo.undo();
    });
    expect(screen.getByTestId('description-sequence-0-name')).toHaveValue('Войны');
    expect(screen.queryByTestId('description-sequence-0-lookup-confirmed')).toBeNull();
    await act(async () => {
      services.undo.redo();
    });
    expect(screen.getByTestId('description-sequence-0-name')).toHaveValue('Войны клонов');
    expect(screen.getByTestId('description-sequence-0-lookup-confirmed')).toHaveTextContent(
      '#3102',
    );
  });

  it('US2: renders Publisher shortDescription (dropdown-only) and all 12 Publisher Series classification states in search and blur disambiguation', async () => {
    const doc = fakeDocument();
    doc.description.publishInfo = { sequences: [{ name: '', children: [] }] };

    const publishers: MaximaPublisherItem[] = [
      {
        id: 410,
        name: 'Прогресс',
        shortDescription: 'Москва',
        bookCount: 1450,
        url: 'https://maxima-library.com/p/410',
      },
      {
        id: 411,
        name: 'Прогресс',
        shortDescription: 'Киев',
        bookCount: 220,
        url: 'https://maxima-library.com/p/411',
      },
      {
        id: 412,
        name: 'Прогресс',
        shortDescription: '   ',
        bookCount: 10,
        url: 'https://maxima-library.com/p/412',
      },
    ];

    const pubSeriesAll12: MaximaPublisherSeriesItem[] = [
      // 1. dup, linked, populated
      {
        id: 5001,
        name: 'Ужастики',
        publishers: [
          {
            id: 410,
            name: 'Прогресс',
            shortDescription: 'Москва',
            url: 'https://maxima-library.com/p/410',
          },
          { id: 401, name: 'АСТ', url: 'https://maxima-library.com/p/401' },
        ],
        unset: false,
        text: '',
        linked: true,
        nameMatch: false,
        isDuplicateName: true,
        hasBooks: true,
        url: 'https://maxima-library.com/ps/5001',
      },
      // 2. dup, linked, empty
      {
        id: 5002,
        name: 'Ужастики',
        publishers: [
          {
            id: 410,
            name: 'Прогресс',
            shortDescription: 'Москва',
            url: 'https://maxima-library.com/p/410',
          },
        ],
        unset: false,
        text: '',
        linked: false,
        nameMatch: false,
        isDuplicateName: true,
        hasBooks: false,
        url: 'https://maxima-library.com/ps/5002',
      },
      // 3. dup, unlinked, populated
      {
        id: 5003,
        name: 'Ужастики',
        publishers: [],
        unset: false,
        text: 'Росмэн',
        linked: false,
        nameMatch: false,
        isDuplicateName: true,
        hasBooks: true,
        url: 'https://maxima-library.com/ps/5003',
      },
      // 4. dup, unlinked, empty
      {
        id: 5004,
        name: 'Ужастики',
        publishers: [],
        unset: false,
        text: 'Росмэн',
        linked: false,
        nameMatch: false,
        isDuplicateName: true,
        hasBooks: false,
        url: 'https://maxima-library.com/ps/5004',
      },
      // 5. dup, unset, empty (must suppress legacy text)
      {
        id: 5005,
        name: 'Ужастики',
        publishers: [],
        unset: true,
        text: 'Скрыть',
        linked: false,
        nameMatch: false,
        isDuplicateName: true,
        hasBooks: false,
        url: 'https://maxima-library.com/ps/5005',
      },
      // 6. dup, unset, populated
      {
        id: 5006,
        name: 'Ужастики',
        publishers: [],
        unset: true,
        text: 'Скрыть',
        linked: false,
        nameMatch: false,
        isDuplicateName: true,
        hasBooks: true,
        url: 'https://maxima-library.com/ps/5006',
      },
      // 7. non-dup, linked, populated
      {
        id: 5007,
        name: 'УникСвязь',
        publishers: [
          {
            id: 410,
            name: 'Прогресс',
            shortDescription: 'Москва',
            url: 'https://maxima-library.com/p/410',
          },
          { id: 401, name: 'АСТ' },
        ],
        unset: false,
        text: '',
        linked: false,
        nameMatch: false,
        isDuplicateName: false,
        hasBooks: true,
        url: 'https://maxima-library.com/ps/5007',
      },
      // 8. non-dup, linked, empty
      {
        id: 5008,
        name: 'УникСвязьПуст',
        publishers: [
          {
            id: 410,
            name: 'Прогресс',
            shortDescription: 'Москва',
            url: 'https://maxima-library.com/p/410',
          },
        ],
        unset: false,
        text: '',
        linked: false,
        nameMatch: false,
        isDuplicateName: false,
        hasBooks: false,
        url: 'https://maxima-library.com/ps/5008',
      },
      // 9. non-dup, unlinked, populated
      {
        id: 5009,
        name: 'УникНаследие',
        publishers: [],
        unset: false,
        text: 'Росмэн',
        linked: false,
        nameMatch: false,
        isDuplicateName: false,
        hasBooks: true,
        url: 'https://maxima-library.com/ps/5009',
      },
      // 10. non-dup, unlinked, empty
      {
        id: 5010,
        name: 'УникНаследиеПуст',
        publishers: [],
        unset: false,
        text: 'Росмэн',
        linked: false,
        nameMatch: false,
        isDuplicateName: false,
        hasBooks: false,
        url: 'https://maxima-library.com/ps/5010',
      },
      // 11. non-dup, unset, empty
      {
        id: 5011,
        name: 'УникБезИздПуст',
        publishers: [],
        unset: true,
        text: 'Скрыть',
        linked: false,
        nameMatch: false,
        isDuplicateName: false,
        hasBooks: false,
        url: 'https://maxima-library.com/ps/5011',
      },
      // 12. non-dup, unset, populated
      {
        id: 5012,
        name: 'УникБезИзд',
        publishers: [],
        unset: true,
        text: 'Скрыть',
        linked: false,
        nameMatch: false,
        isDuplicateName: false,
        hasBooks: true,
        url: 'https://maxima-library.com/ps/5012',
      },
    ];

    const { store, openedUrls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'publisher') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            total: publishers.length,
            totalPages: 1,
            items: publishers,
          };
        }
        if (p.kind === 'publisherSeries') {
          return {
            ok: true,
            page: 0,
            hasMore: false,
            total: pubSeriesAll12.length,
            totalPages: 1,
            items: pubSeriesAll12,
          };
        }
        return { ok: true, page: 0, hasMore: false, total: 0, totalPages: 0, items: [] };
      },
      onExists: (p) => {
        if (p.kind === 'publisher') {
          return { ok: true, kind: 'publisher', items: publishers.slice(0, 2) };
        }
        if (p.kind === 'publisherSeries') {
          return { ok: true, kind: 'publisherSeries', items: pubSeriesAll12.slice(1, 4) };
        }
        return { ok: true, kind: 'person', matchedIds: [] };
      },
    });

    vi.useFakeTimers();
    const pubInput = screen.getByTestId('description-publish-publisher');
    fireEvent.change(pubInput, { target: { value: 'Прогресс' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    // Publisher search shows dimmed (short description) and omits whitespace-only description.
    expect(
      screen.getByTestId('description-publish-publisher-lookup-item-short-desc-410').textContent,
    ).toBe(' (Москва)');
    expect(
      screen.getByTestId('description-publish-publisher-lookup-item-short-desc-411').textContent,
    ).toBe(' (Киев)');
    expect(
      screen.queryByTestId('description-publish-publisher-lookup-item-short-desc-412'),
    ).toBeNull();
    expect(
      screen.getByTestId('description-publish-publisher-lookup-item-412').textContent,
    ).not.toContain('()');

    // Blur disambiguation for exact homonym publishers also shows dimmed (short description).
    await act(async () => {
      fireEvent.blur(pubInput);
    });
    expect(screen.getByTestId('description-publish-publisher-lookup-disambiguation')).toBeVisible();
    expect(
      screen.getByTestId('description-publish-publisher-lookup-item-short-desc-411').textContent,
    ).toBe(' (Киев)');
    // Clicking the dimmed note populates ONLY clean publisher name; confirmed row & model never contain 'Киев'.
    await act(async () => {
      fireEvent.click(
        screen.getByTestId('description-publish-publisher-lookup-item-short-desc-411'),
      );
    });
    expect(pubInput).toHaveValue('Прогресс');
    expect(store.getState().document?.description.publishInfo?.publisher).toBe('Прогресс');
    expect(screen.getByTestId('description-publish-info-form').textContent).not.toContain('Киев');

    // Publisher Series: verify all 12 classification matrix rows.
    const psInput = screen.getByTestId('description-publish-sequence-0-name');
    fireEvent.change(psInput, { target: { value: 'Ужастики' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    const row = (id: number) =>
      screen.getByTestId(`description-publish-sequence-0-lookup-item-${id}`);
    const hint = (id: number) =>
      screen.queryByTestId(`description-publish-sequence-0-lookup-item-hint-${id}`);
    const sub = (id: number) => row(id).querySelector('.mfbe-ml-item-subtitle');

    // 1..6: Duplicate rows (single-bracket hint, redundant Publisher: tail omitted).
    expect(hint(5001)?.textContent).toBe(' (Прогресс [Москва] | АСТ)');
    expect(sub(5001)).toBeNull();
    expect(hint(5002)?.textContent).toBe(' (Прогресс [Москва], 0 books)');
    expect(sub(5002)).toBeNull();
    expect(hint(5003)?.textContent).toBe(' (Росмэн?)');
    expect(sub(5003)).toBeNull();
    expect(hint(5004)?.textContent).toBe(' (Росмэн?, 0 books)');
    expect(sub(5004)).toBeNull();
    expect(hint(5005)?.textContent).toBe(' (0 books)');
    expect(hint(5005)?.textContent).not.toContain('Скрыть');
    expect(sub(5005)).toBeNull();
    expect(hint(5006)).toBeNull();
    expect(sub(5006)).toBeNull();

    // 7..12: Non-duplicate rows (site-aligned Publisher: tail with clickable links (note) or legacy ?).
    expect(hint(5007)).toBeNull();
    expect(sub(5007)?.textContent).toBe('Publisher: Прогресс (Москва) | АСТ');
    expect(
      screen.getByTestId('description-publish-sequence-0-lookup-item-5007-publisher-410').tagName,
    ).toBe('A');
    expect(
      screen.queryByTestId('description-publish-sequence-0-lookup-item-5007-publisher-401'),
    ).toBeNull();
    expect(hint(5008)?.textContent).toBe(' (0 books)');
    expect(sub(5008)?.textContent).toBe('Publisher: Прогресс (Москва)');
    expect(hint(5009)).toBeNull();
    expect(sub(5009)?.textContent).toBe('Publisher: Росмэн?');
    expect(hint(5010)?.textContent).toBe(' (0 books)');
    expect(sub(5010)?.textContent).toBe('Publisher: Росмэн?');
    expect(hint(5011)?.textContent).toBe(' (0 books)');
    expect(sub(5011)).toBeNull();
    expect(hint(5012)).toBeNull();
    expect(sub(5012)).toBeNull();

    // Clicking linked publisher opens app.openUrl without selecting row or closing dropdown.
    fireEvent.click(
      screen.getByTestId('description-publish-sequence-0-lookup-item-5001-publisher-410'),
    );
    expect(openedUrls).toContain('https://maxima-library.com/p/410');
    expect(screen.getByTestId('description-publish-sequence-0-lookup-dropdown')).toBeVisible();

    // Blur disambiguation on Publisher Series renders the same rich hints and hides pager.
    await act(async () => {
      fireEvent.blur(psInput);
    });
    expect(
      screen.getByTestId('description-publish-sequence-0-lookup-disambiguation'),
    ).toBeVisible();
    expect(screen.queryByTestId('description-publish-sequence-0-lookup-page')).toBeNull();
    expect(hint(5003)?.textContent).toBe(' (Росмэн?)');

    // Picking inserts ONLY the clean stored series name (zero brackets or '?').
    await act(async () => {
      fireEvent.click(row(5003));
    });
    expect(psInput).toHaveValue('Ужастики');
    expect(store.getState().document?.description.publishInfo?.sequences[0]?.name).toBe('Ужастики');
  });

  it('US3: displays uniform Page X of Y across all 4 entities, hides pager on single-page/exact-30/empty/blur lists, resets on tab switch, and supports legacy Page X fallback', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      { firstName: 'Лев', middleName: '', lastName: 'Толстой', homePages: [], emails: [] },
    ];
    doc.description.titleInfo.sequences = [{ name: '', children: [] }];
    doc.description.customInfo = [{ infoType: 'mlauthorid', text: '101 Толстой Лев' }];
    doc.description.publishInfo = { publisher: 'АСТ', sequences: [{ name: '', children: [] }] };

    const makePersons = (count: number, start: number): MaximaPersonItem[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: start + idx,
        lastName: 'Странич',
        firstName: `И${idx + 1}`,
        middleName: '',
        fullName: `Странич И${idx + 1}`,
        url: `https://maxima-library.com/a/${start + idx}`,
      }));

    await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'person') {
          if (p.lastName === 'Ровно30') {
            return {
              ok: true,
              page: 0,
              hasMore: false,
              total: 30,
              totalPages: 1,
              items: makePersons(30, 1000),
            };
          }
          if (p.lastName === 'Ровно60') {
            return {
              ok: true,
              page: p.page,
              hasMore: p.page === 0,
              total: 60,
              totalPages: 2,
              items: makePersons(30, 1100 + p.page * 30),
            };
          }
          if (p.lastName === 'Наследие') {
            return {
              ok: true,
              page: p.page,
              hasMore: p.page === 0,
              items: makePersons(p.page === 0 ? 30 : 4, 1200 + p.page * 30),
            };
          }
          if (p.lastName === 'Пусто') {
            return { ok: true, page: 0, hasMore: false, total: 0, totalPages: 0, items: [] };
          }
          // 62 items -> 3 pages
          return {
            ok: true,
            page: p.page,
            hasMore: p.page < 2,
            total: 62,
            totalPages: 3,
            items: makePersons(p.page === 2 ? 2 : 30, 1300 + p.page * 30),
          };
        }
        if (p.kind === 'authorSeries') {
          const isNarrow = p.narrow === 'authors';
          return {
            ok: true,
            page: p.page,
            hasMore: !isNarrow && p.page < 2,
            total: isNarrow ? 4 : 62,
            totalPages: isNarrow ? 1 : 3,
            items: [
              {
                id: 3500 + p.page,
                name: `Серия ${p.page}`,
                authors: isNarrow,
                makers: false,
                url: 'https://maxima-library.com/s/3500',
              },
            ],
          };
        }
        if (p.kind === 'publisher') {
          return {
            ok: true,
            page: p.page,
            hasMore: p.page < 2,
            total: 62,
            totalPages: 3,
            items: [
              {
                id: 4500 + p.page,
                name: `Издатель ${p.page}`,
                bookCount: 5,
                url: 'https://maxima-library.com/p/4500',
              },
            ],
          };
        }
        // publisherSeries
        const isPubTab = p.restrict === true;
        return {
          ok: true,
          page: p.page,
          hasMore: !isPubTab && p.page < 1,
          total: isPubTab ? 2 : 60,
          totalPages: isPubTab ? 1 : 2,
          items: [
            {
              id: 5500 + p.page,
              name: `ИздСерия ${p.page}`,
              publishers: [{ id: 401, name: 'АСТ' }],
              text: '',
              linked: isPubTab,
              nameMatch: false,
              url: 'https://maxima-library.com/ps/5500',
            },
          ],
        };
      },
    });

    vi.useFakeTimers();
    const authorLast = screen.getByTestId('description-author-0-last');

    // 62-item Persons -> Page 1 of 3 -> Page 2 of 3 -> Page 3 of 3 (no raw count 62).
    fireEvent.change(authorLast, { target: { value: 'ШестьдесятДва' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 1 of 3');
    expect(screen.getByTestId('description-author-0-lookup-page').textContent).not.toContain('62');
    expect(screen.getByTestId('description-author-0-lookup-prev')).toBeDisabled();
    expect(screen.getByTestId('description-author-0-lookup-next')).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 2 of 3');
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 3 of 3');
    expect(screen.getByTestId('description-author-0-lookup-prev')).toBeEnabled();
    expect(screen.getByTestId('description-author-0-lookup-next')).toBeDisabled();

    // Exact 30 items -> hides pager completely while Close stays visible.
    fireEvent.change(authorLast, { target: { value: 'Ровно30' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId('description-author-0-lookup-page')).toBeNull();
    expect(screen.queryByTestId('description-author-0-lookup-next')).toBeNull();
    expect(screen.getByTestId('description-author-0-lookup-close')).toBeVisible();

    // Exact 60 items -> Page 2 of 2 has Next disabled.
    fireEvent.change(authorLast, { target: { value: 'Ровно60' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 1 of 2');
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 2 of 2');
    expect(screen.getByTestId('description-author-0-lookup-next')).toBeDisabled();

    // 0 results -> pager hidden, Close visible.
    fireEvent.change(authorLast, { target: { value: 'Пусто' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId('description-author-0-lookup-page')).toBeNull();
    expect(screen.getByTestId('description-author-0-lookup-close')).toBeVisible();

    // Legacy v2 omitting totalPages -> falls back to Page 1 / Page 2.
    fireEvent.change(authorLast, { target: { value: 'Наследие' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 1');
    expect(screen.getByTestId('description-author-0-lookup-page').textContent).not.toContain('of');
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-author-0-lookup-next'));
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 2');
    fireEvent.click(screen.getByTestId('description-author-0-lookup-close'));

    // Author Series: Page 1 of 3 on All -> switching to Authors' series tab hides pager (1 page).
    const seqInput = screen.getByTestId('description-sequence-0-name');
    fireEvent.change(seqInput, { target: { value: 'Лист' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-sequence-0-lookup-page')).toHaveTextContent(
      'Page 1 of 3',
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-lookup-tab-authors'));
    });
    expect(screen.queryByTestId('description-sequence-0-lookup-page')).toBeNull();
    fireEvent.click(screen.getByTestId('description-sequence-0-lookup-close'));

    // Publisher: Page 1 of 3.
    const pubInput = screen.getByTestId('description-publish-publisher');
    fireEvent.change(pubInput, { target: { value: 'Издат' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByTestId('description-publish-publisher-lookup-page')).toHaveTextContent(
      'Page 1 of 3',
    );
    fireEvent.click(screen.getByTestId('description-publish-publisher-lookup-close'));

    // Publisher Series: Page 1 of 2 on All -> By publisher hides pager (1 page).
    const psInput = screen.getByTestId('description-publish-sequence-0-name');
    fireEvent.change(psInput, { target: { value: 'ИздСерия' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByTestId('description-publish-sequence-0-lookup-page')).toHaveTextContent(
      'Page 1 of 2',
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('description-publish-sequence-0-lookup-tab-publisher'));
    });
    expect(screen.queryByTestId('description-publish-sequence-0-lookup-page')).toBeNull();
  });

  it('US4: preserves verbatim normalized queries & server order, escapes XSS safely, live-translates en/ru/uk labels, navigates keyboard cleanly with embedded links, and stays silent offline/Document/Source', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.sequences = [{ name: '', children: [] }];
    doc.description.publishInfo = { sequences: [{ name: '', children: [] }] };
    doc.description.srcTitleInfo = {
      ...emptyTitleInfo(),
      bookTitle: 'Src',
      authors: [{ firstName: 'A', middleName: '', lastName: 'B', homePages: [], emails: [] }],
      sequences: [{ name: '', children: [] }],
    };

    const { searchCalls, existsCalls } = await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'publisher') {
          return {
            ok: true,
            page: 0,
            hasMore: true,
            total: 62,
            totalPages: 3,
            items: [
              {
                id: 902,
                name: 'Z-LiteralFirst',
                shortDescription: '<script>alert("pub")</script> & "quotes"',
                bookCount: 10,
                url: 'https://maxima-library.com/p/902',
              },
              {
                id: 901,
                name: 'A-NormalizedSecond',
                shortDescription:
                  'российское издательство с длинным названием и скобками (Москва, 1990–2026)',
                bookCount: 5,
                url: 'https://maxima-library.com/p/901',
              },
            ],
          };
        }
        if (p.kind === 'authorSeries') {
          return {
            ok: true,
            page: 0,
            hasMore: true,
            total: 62,
            totalPages: 3,
            items: [
              {
                id: 9101,
                name: 'S.T.A.L.K.E.R.',
                authors: false,
                makers: false,
                isDuplicateName: true,
                hasBooks: true,
                ancestors: [
                  {
                    id: 9100,
                    name: '<script>alert("anc")</script>',
                    url: 'https://maxima-library.com/s/9100',
                  },
                ],
                seriesAuthors: [
                  {
                    id: 9110,
                    lastName: 'Автор',
                    firstName: '<b>X</b>',
                    middleName: '',
                    displayName: 'Автор, <b>X</b>',
                    shortDescription: '<img src=x onerror=alert(1)>',
                    url: 'https://maxima-library.com/a/9110',
                  },
                ],
                totalAuthorCount: 3,
                url: 'https://maxima-library.com/s/9101',
              },
              {
                id: 9102,
                name: 'Пустая',
                authors: false,
                makers: false,
                isDuplicateName: false,
                hasBooks: false,
                url: 'https://maxima-library.com/s/9102',
              },
            ],
          };
        }
        return {
          ok: true,
          page: 0,
          hasMore: false,
          total: 1,
          totalPages: 1,
          items: [
            {
              id: 9201,
              name: 'ИздСерия',
              publishers: [],
              unset: false,
              text: '<script>alert("leg")</script>',
              linked: false,
              nameMatch: false,
              isDuplicateName: false,
              hasBooks: false,
              url: 'https://maxima-library.com/ps/9201',
            },
          ],
        };
      },
    });

    vi.useFakeTimers();

    // 1. Verbatim normalized queries & server ordering preserved; blur validation stays strictly exact.
    const pubInput = screen.getByTestId('description-publish-publisher');
    fireEvent.change(pubInput, { target: { value: '  HarperCollins  ' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(searchCalls[0]).toMatchObject({ kind: 'publisher', publisherName: 'HarperCollins' });
    const pubOptions = screen
      .getByTestId('description-publish-publisher-lookup-list')
      .querySelectorAll('[role="option"]');
    expect(pubOptions[0]).toHaveAttribute(
      'data-testid',
      'description-publish-publisher-lookup-item-902',
    );
    expect(pubOptions[1]).toHaveAttribute(
      'data-testid',
      'description-publish-publisher-lookup-item-901',
    );
    expect(
      screen
        .getByTestId('description-publish-publisher-lookup-dropdown')
        .querySelectorAll('script'),
    ).toHaveLength(0);
    expect(
      screen.getByTestId('description-publish-publisher-lookup-item-short-desc-902').textContent,
    ).toBe(' (<script>alert("pub")</script> & "quotes")');

    await act(async () => {
      fireEvent.blur(pubInput);
    });
    expect(existsCalls[0]).toEqual({ kind: 'publisher', publisherName: 'HarperCollins' });

    // 2. Author Series: punctuation query, XSS escaping, live ru/uk/en localization, keyboard nav with inline links.
    const seqInput = screen.getByTestId('description-sequence-0-name');
    fireEvent.change(seqInput, { target: { value: 'Я - вор' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(searchCalls.at(-1)).toMatchObject({ kind: 'authorSeries', seriesName: 'Я - вор' });
    const seqDropdown = screen.getByTestId('description-sequence-0-lookup-dropdown');
    expect(seqDropdown.querySelectorAll('script')).toHaveLength(0);
    expect(seqDropdown.querySelectorAll('img')).toHaveLength(0);
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-9101').textContent).toBe(
      ' (Автор, <b>X</b> [<img src=x onerror=alert(1)>]; and 2 more; Subseries in <script>alert("anc")</script>)',
    );
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-9102').textContent).toBe(
      ' (0 books)',
    );
    expect(screen.getByTestId('description-sequence-0-lookup-page')).toHaveTextContent(
      'Page 1 of 3',
    );

    // Live language switching ru -> uk -> en updates all new labels immediately!
    await act(async () => {
      await changeLanguage('ru');
    });
    expect(
      screen.getByTestId('description-sequence-0-lookup-item-hint-9101').textContent,
    ).toContain('и ещё 2; Подсерия в серии');
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-9102').textContent).toBe(
      ' (0 книг)',
    );
    expect(screen.getByTestId('description-sequence-0-lookup-page')).toHaveTextContent(
      'Страница 1 из 3',
    );

    await act(async () => {
      await changeLanguage('uk');
    });
    expect(
      screen.getByTestId('description-sequence-0-lookup-item-hint-9101').textContent,
    ).toContain('і ще 2; Підсерія в');
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-9102').textContent).toBe(
      ' (0 книг)',
    );
    expect(screen.getByTestId('description-sequence-0-lookup-page')).toHaveTextContent(
      'Сторінка 1 із 3',
    );

    // Keyboard ArrowDown -> ArrowUp -> Escape works cleanly with embedded links.
    fireEvent.keyDown(seqInput, { key: 'ArrowDown' });
    expect(screen.getByTestId('description-sequence-0-lookup-item-9102')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.keyDown(seqInput, { key: 'ArrowUp' });
    expect(screen.getByTestId('description-sequence-0-lookup-item-9101')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.keyDown(seqInput, { key: 'Escape' });
    expect(screen.queryByTestId('description-sequence-0-lookup-dropdown')).toBeNull();

    // 3. Publisher Series: punctuation-only query '---', XSS escaping, live Publisher: ru/uk/en prefix.
    const psInput = screen.getByTestId('description-publish-sequence-0-name');
    fireEvent.change(psInput, { target: { value: '---' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(searchCalls.at(-1)).toMatchObject({ kind: 'publisherSeries', seriesName: '---' });
    const psItem = screen.getByTestId('description-publish-sequence-0-lookup-item-9201');
    expect(psItem.querySelectorAll('script')).toHaveLength(0);
    expect(psItem.querySelector('.mfbe-ml-item-subtitle')?.textContent).toBe(
      'Видавництво: <script>alert("leg")</script>?',
    );
    await act(async () => {
      await changeLanguage('ru');
    });
    expect(psItem.querySelector('.mfbe-ml-item-subtitle')?.textContent).toBe(
      'Издательство: <script>alert("leg")</script>?',
    );
    await act(async () => {
      await changeLanguage('en');
    });
    expect(psItem.querySelector('.mfbe-ml-item-subtitle')?.textContent).toBe(
      'Publisher: <script>alert("leg")</script>?',
    );
    fireEvent.click(screen.getByTestId('description-publish-sequence-0-lookup-close'));

    // 4. Source title info sequence stays completely offline/silent (0 lookup calls).
    const beforeCalls = searchCalls.length;
    const srcSeq = screen.getByTestId('description-sti-sequence-0-name');
    fireEvent.change(srcSeq, { target: { value: 'STALKER' } });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(searchCalls.length).toBe(beforeCalls);
  });

  it('Convergence: hides stale pager during debounce across hooks, supports Makers tab / nested series / author fallback & integer bounds, and hides pager on loading/error/type-prompt', async () => {
    const doc = fakeDocument();
    doc.description.titleInfo.authors = [
      { firstName: 'Лев', middleName: '', lastName: 'Толстой', homePages: [], emails: [] },
    ];
    doc.description.titleInfo.translators = [
      { firstName: 'Аркадий', middleName: '', lastName: 'Первомайский', homePages: [], emails: [] },
    ];
    doc.description.titleInfo.sequences = [{ name: '', children: [] }];
    doc.description.customInfo = [
      { infoType: 'mlauthorid', text: '101 Толстой Лев' },
      { infoType: 'mltranslatorid', text: '107 Первомайский Аркадий' },
    ];
    doc.description.publishInfo = { sequences: [{ name: '', children: [] }] };

    let resolveDeferred: ((res: MaximaLookupSearchResult) => void) | null = null;

    await mountDescription({
      enabled: true,
      document: doc,
      onSearch: (p) => {
        if (p.kind === 'person') {
          if (p.lastName === 'Медленный') {
            return new Promise<MaximaLookupSearchResult>((resolve) => {
              resolveDeferred = resolve;
            });
          }
          if (p.lastName === 'Ошибка') {
            return { ok: false, code: 'server_error', message: 'Boom' };
          }
          if (p.lastName === 'Нецелый') {
            return {
              ok: true,
              page: 0,
              hasMore: true,
              totalPages: 1.5,
              items: [
                {
                  id: 7701,
                  lastName: 'Нецелый',
                  firstName: 'Тест',
                  middleName: '',
                  fullName: 'Нецелый Тест',
                  url: 'https://maxima-library.com/a/7701',
                },
              ],
            };
          }
          return {
            ok: true,
            page: p.page,
            hasMore: true,
            total: 62,
            totalPages: 3,
            items: [
              {
                id: 7700,
                lastName: 'Дебаунс',
                firstName: 'Один',
                middleName: '',
                fullName: 'Дебаунс Один',
                url: 'https://maxima-library.com/a/7700',
              },
            ],
          };
        }
        if (p.kind === 'publisher') {
          return {
            ok: true,
            page: p.page,
            hasMore: true,
            total: 62,
            totalPages: 3,
            items: [
              {
                id: 7800,
                name: 'ИздатДебаунс',
                bookCount: 12,
                url: 'https://maxima-library.com/p/7800',
              },
            ],
          };
        }
        if (p.kind === 'authorSeries') {
          return {
            ok: true,
            page: p.page,
            hasMore: true,
            total: 62,
            totalPages: 3,
            items: [
              {
                id: 7901,
                name: 'ФильтрацияАвторов',
                authors: false,
                makers: true,
                url: 'https://maxima-library.com/s/7901',
                isDuplicateName: true,
                hasBooks: true,
                seriesAuthors: [
                  // Leading empty entry must be filtered BEFORE slicing to 3 so 4th entry survives.
                  {
                    id: 1,
                    lastName: '',
                    firstName: '',
                    middleName: '',
                    displayName: '   ',
                    url: 'https://maxima-library.com/a/1',
                  },
                  // Empty displayName falls back cleanly to lastName + firstName + middleName.
                  {
                    id: 2,
                    lastName: 'Иванов',
                    firstName: 'Пётр',
                    middleName: 'Сергеевич',
                    displayName: '',
                    url: 'https://maxima-library.com/a/2',
                  },
                  {
                    id: 3,
                    lastName: 'Петров',
                    firstName: 'Иван',
                    middleName: '',
                    displayName: 'Петров, Иван',
                    url: 'https://maxima-library.com/a/3',
                  },
                  {
                    id: 4,
                    lastName: 'Сидоров',
                    firstName: 'Олег',
                    middleName: '',
                    displayName: 'Сидоров, Олег',
                    url: 'https://maxima-library.com/a/4',
                  },
                ],
                // Non-integer totalAuthorCount must be ignored (never "and 1.5 more").
                totalAuthorCount: 4.5,
              },
            ],
          };
        }
        return { ok: true, page: 0, hasMore: false, total: 0, totalPages: 0, items: [] };
      },
    });

    vi.useFakeTimers();

    // 1. F1 regression: editing query during open multi-page dropdown hides stale pager during debounce (no legacy Page 1 flash).
    const authorLast = screen.getByTestId('description-author-0-last');
    fireEvent.change(authorLast, { target: { value: 'Дебаунс' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 1 of 3');
    // Type another character -> before debounce fires, stale pager MUST be hidden (not flashing 'Page 1').
    fireEvent.change(authorLast, { target: { value: 'Дебаунс2' } });
    expect(screen.queryByTestId('description-author-0-lookup-page')).toBeNull();
    expect(screen.queryByTestId('description-author-0-lookup-next')).toBeNull();
    expect(screen.getByTestId('description-author-0-lookup-close')).toBeVisible();

    // Non-integer totalPages (1.5) falls back to legacy Page 1.
    fireEvent.change(authorLast, { target: { value: 'Нецелый' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-page')).toHaveTextContent('Page 1');
    expect(screen.getByTestId('description-author-0-lookup-page').textContent).not.toContain('of');

    // Loading state hides pager while Close stays visible; editing query mid-flight invalidates the stale response.
    fireEvent.change(authorLast, { target: { value: 'Медленный' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-loading')).toBeVisible();
    expect(screen.queryByTestId('description-author-0-lookup-page')).toBeNull();
    expect(screen.getByTestId('description-author-0-lookup-close')).toBeVisible();
    fireEvent.change(authorLast, { target: { value: 'НовыйЗапрос' } });
    await act(async () => {
      resolveDeferred?.({
        ok: true,
        page: 0,
        hasMore: true,
        total: 90,
        totalPages: 3,
        items: [
          {
            id: 9999,
            lastName: 'Устаревший',
            firstName: 'Ответ',
            middleName: '',
            fullName: 'Устаревший Ответ',
            url: 'https://maxima-library.com/p/9999',
          },
        ],
      });
    });
    expect(screen.queryByTestId('description-author-0-lookup-item-9999')).toBeNull();
    expect(screen.queryByTestId('description-author-0-lookup-page')).toBeNull();

    // Error state hides pager while Close stays visible.
    fireEvent.change(authorLast, { target: { value: 'Ошибка' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-author-0-lookup-error')).toBeVisible();
    expect(screen.queryByTestId('description-author-0-lookup-page')).toBeNull();
    expect(screen.getByTestId('description-author-0-lookup-close')).toBeVisible();
    fireEvent.click(screen.getByTestId('description-author-0-lookup-close'));

    // 2. Publisher debounce window also hides stale pager cleanly.
    const pubInput = screen.getByTestId('description-publish-publisher');
    fireEvent.change(pubInput, { target: { value: 'Издат' } });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByTestId('description-publish-publisher-lookup-page')).toHaveTextContent(
      'Page 1 of 3',
    );
    fireEvent.change(pubInput, { target: { value: 'Издат2' } });
    expect(screen.queryByTestId('description-publish-publisher-lookup-page')).toBeNull();
    fireEvent.click(screen.getByTestId('description-publish-publisher-lookup-close'));

    // 3. Author Series: typeToSearchPrompt hides pager; Makers' series tab + filter-before-slice + empty-displayName fallback + non-integer totalAuthorCount ignored; debounce hides stale pager; nested sequence renders hints.
    const seqInput = screen.getByTestId('description-sequence-0-name');
    fireEvent.focus(seqInput);
    expect(screen.getByTestId('description-sequence-0-lookup-type-prompt')).toBeVisible();
    expect(screen.queryByTestId('description-sequence-0-lookup-page')).toBeNull();
    expect(screen.getByTestId('description-sequence-0-lookup-close')).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByTestId('description-sequence-0-lookup-tab-makers'));
    });
    expect(screen.getByTestId('description-sequence-0-lookup-item-hint-7901').textContent).toBe(
      ' (Иванов Пётр Сергеевич; Петров, Иван; Сидоров, Олег)',
    );
    expect(screen.getByTestId('description-sequence-0-lookup-page')).toHaveTextContent(
      'Page 1 of 3',
    );
    // Debounce on Author Series also clears stale pager immediately.
    fireEvent.change(seqInput, { target: { value: 'Фильтр' } });
    expect(screen.queryByTestId('description-sequence-0-lookup-page')).toBeNull();
    fireEvent.click(screen.getByTestId('description-sequence-0-lookup-close'));

    // Nested Author Series row renders Feature 032 single-bracket hints too.
    fireEvent.click(screen.getByTestId('description-sequence-0-add-nested'));
    const nestedInput = screen.getByTestId('description-sequence-0-0-name');
    fireEvent.change(nestedInput, { target: { value: 'Фильтр' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId('description-sequence-0-0-lookup-item-hint-7901').textContent).toBe(
      ' (Иванов Пётр Сергеевич; Петров, Иван; Сидоров, Олег)',
    );
  });
});
