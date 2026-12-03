import { defineComponent, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestJson } from '../../shared/api/client';
import { useDeviceTelemetry } from './useDeviceTelemetry';

vi.mock('../../shared/api/client', () => ({ requestJson: vi.fn() }));
let page;
let isHidden;
const reading = (id = 2) => ({
    status: { Updated: 'Now ' + id, PS1: id },
    latest_reading: { id, epoch_ms: 1796248800000, timestamp: '2026-12-02T14:00:00-08:00' },
});
const history = (id = 1) => ({
    graph: {
        points: [{ id, epoch_ms: 1796248800000, timestamp: '2026-12-02T14:00:00-08:00', temp: 20 }],
    },
});
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
};
function mountPolling(loaded = false) {
    const url = ref('/devices/1/telemetry');
    const deviceKey = ref('TEST-1');
    let live;
    page = mount(
        defineComponent({
            setup() {
                live = useDeviceTelemetry({
                    url: () => url.value,
                    deviceKey: () => deviceKey.value,
                    initialStatus: () => ({ Updated: 'Earlier', PS1: 10 }),
                    initialPoints: () => history(10).graph.points,
                    initialLoaded: () => loaded,
                });
                return () => null;
            },
        }),
    );
    return { live, url, deviceKey };
}
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-02T23:00:00Z'));
    requestJson.mockReset();
    isHidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => isHidden);
});
afterEach(() => {
    page?.unmount();
    vi.restoreAllMocks();
    vi.useRealTimers();
});
async function visibility(hidden) {
    isHidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
}
function realShapes() {
    requestJson.mockImplementation((url) =>
        Promise.resolve(url.endsWith('section=status') ? reading() : history()),
    );
}

it('starts independent 60000ms requests immediately and displays status before unresolved history', async () => {
    const status = deferred(),
        graph = deferred();
    requestJson.mockImplementation((url) =>
        url.endsWith('status') ? status.promise : graph.promise,
    );
    const { live } = mountPolling();
    expect(requestJson.mock.calls.map(([url]) => url)).toEqual([
        '/devices/1/telemetry?section=status',
        '/devices/1/telemetry?section=history',
    ]);
    for (const [, options] of requestJson.mock.calls)
        expect(options).toEqual({ signal: expect.any(AbortSignal), timeout: 60000 });
    expect(requestJson.mock.calls[0][1].signal).not.toBe(requestJson.mock.calls[1][1].signal);
    status.resolve(reading(4));
    await flushPromises();
    expect(live.status.value.PS1).toBe(4);
    expect(live.statusLoaded.value).toBe(true);
    expect(live.historyPhase.value).toBe('loading');
    graph.resolve(history(1));
    await flushPromises();
    expect(live.latestReading.value.id).toBe(4);
    expect(live.points.value[0].id).toBe(1);
});

it('retries history alone with a fresh controller and preserves healthy status', async () => {
    requestJson.mockImplementation((url) =>
        url.endsWith('status') ? Promise.resolve(reading()) : Promise.reject(new Error('offline')),
    );
    const { live } = mountPolling();
    await flushPromises();
    expect(live.historyPhase.value).toBe('error');
    expect(live.statusPhase.value).toBe('success');
    expect(live.status.value.PS1).toBe(2);
    const previous = requestJson.mock.calls[1][1].signal;
    requestJson.mockResolvedValue(history(3));
    await live.retryHistory();
    expect(requestJson).toHaveBeenCalledTimes(3);
    expect(requestJson.mock.calls[2][0]).toContain('section=history');
    expect(requestJson.mock.calls[2][1].signal).not.toBe(previous);
    expect(live.status.value.PS1).toBe(2);
    expect(live.historyError.value).toBe('');
    expect(live.points.value[0].id).toBe(3);
});

it('keeps history healthy on a status failure and distinguishes later successful empty status from failure', async () => {
    requestJson.mockImplementation((url) =>
        url.endsWith('status') ? Promise.reject(new Error('offline')) : Promise.resolve(history()),
    );
    const { live } = mountPolling(true);
    await flushPromises();
    expect(live.status.value.PS1).toBe(10);
    expect(live.statusError.value).toContain('last available data');
    expect(live.historyPhase.value).toBe('success');
    requestJson.mockResolvedValue({ status: { Updated: 'N/A', PS1: null }, latest_reading: null });
    await live.retryStatus();
    expect(live.statusPhase.value).toBe('empty');
    expect(live.status.value.PS1).toBeNull();
    expect(live.latestReading.value).toBeNull();
    expect(live.points.value[0].id).toBe(1);
    expect(requestJson.mock.calls.filter(([url]) => url.endsWith('history'))).toHaveLength(1);
});

it.each(['status', 'history'])(
    'settles malformed %s without discarding the other section',
    async (section) => {
        requestJson.mockImplementation((url) =>
            Promise.resolve(
                url.endsWith(section) ? {} : url.endsWith('status') ? reading() : history(),
            ),
        );
        const { live } = mountPolling();
        await flushPromises();
        expect(live[section + 'Phase'].value).toBe('error');
        expect(live[section + 'Error'].value).toContain('No data is available yet');
        expect(live[section === 'status' ? 'historyPhase' : 'statusPhase'].value).toBe('success');
    },
);

it('polls status every minute without overlap even when history remains pending; hidden tabs cancel both', async () => {
    const graph = deferred();
    requestJson.mockImplementation((url) =>
        url.endsWith('status') ? Promise.resolve(reading()) : graph.promise,
    );
    const { live } = mountPolling();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(59999);
    expect(requestJson).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestJson).toHaveBeenCalledTimes(3);
    expect(requestJson.mock.calls[2][0]).toContain('section=status');
    await visibility(true);
    expect(requestJson.mock.calls[1][1].signal.aborted).toBe(true);
    graph.resolve(history(99));
    await flushPromises();
    expect(live.historyLoaded.value).toBe(false);
    await vi.advanceTimersByTimeAsync(180000);
    expect(requestJson).toHaveBeenCalledTimes(3);
    realShapes();
    await visibility(false);
    await flushPromises();
    expect(requestJson).toHaveBeenCalledTimes(5);
    expect(live.points.value[0].id).toBe(1);
});

it('aborts both on teardown and rejects late completion even if transport ignores cancellation', async () => {
    const status = deferred(),
        graph = deferred();
    requestJson.mockImplementation((url) =>
        url.endsWith('status') ? status.promise : graph.promise,
    );
    const { live } = mountPolling();
    const signals = requestJson.mock.calls.map(([, options]) => options.signal);
    page.unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    status.resolve(reading(99));
    graph.resolve(history(99));
    await flushPromises();
    expect(live.status.value.PS1).toBe(10);
    expect(live.points.value[0].id).toBe(10);
    await vi.advanceTimersByTimeAsync(180000);
    expect(requestJson).toHaveBeenCalledTimes(2);
});

it('switches both device generations and rejects earlier responses', async () => {
    const oldStatus = deferred(),
        oldHistory = deferred();
    requestJson.mockImplementation((url) =>
        url.endsWith('status') ? oldStatus.promise : oldHistory.promise,
    );
    const { live, url, deviceKey } = mountPolling();
    const oldSignals = requestJson.mock.calls.map(([, options]) => options.signal);
    realShapes();
    url.value = '/devices/2/telemetry';
    deviceKey.value = 'TEST-2';
    await flushPromises();
    expect(oldSignals.every((signal) => signal.aborted)).toBe(true);
    expect(
        requestJson.mock.calls.slice(2).every(([path]) => path.startsWith('/devices/2/telemetry?')),
    ).toBe(true);
    oldStatus.resolve(reading(99));
    oldHistory.resolve(history(99));
    await flushPromises();
    expect(live.status.value.PS1).toBe(2);
    expect(live.points.value[0].id).toBe(1);
});

it.each([401, 403, 404, 410, 419])(
    'stops both lifecycles on access failure %s without retry loops or data loss',
    async (status) => {
        requestJson.mockRejectedValue({ status });
        const { live } = mountPolling(true);
        await flushPromises();
        expect(live.stopped.value).toBe(true);
        expect(live.message.value).toContain('Automatic updates stopped');
        expect(live.status.value.PS1).toBe(10);
        expect(live.points.value[0].id).toBe(10);
        await live.retryHistory();
        await live.retryStatus();
        await visibility(true);
        await vi.advanceTimersByTimeAsync(180000);
        await visibility(false);
        expect(requestJson).toHaveBeenCalledTimes(2);
    },
);

it('cancels both sections at the shared session boundary', async () => {
    requestJson.mockImplementation(() => deferred().promise);
    const { live } = mountPolling();
    window.dispatchEvent(new CustomEvent('session:expired'));
    expect(requestJson.mock.calls.every(([, options]) => options.signal.aborted)).toBe(true);
    expect(live.stopped.value).toBe(true);
});

it('uses independent full deadlines for separately started retries (virtual adapter, not native XHR timing)', async () => {
    let statusAttempts = 0;
    requestJson.mockImplementation((url, options) => {
        if (url.endsWith('status') && statusAttempts++ === 0)
            return Promise.reject(new Error('immediate fault'));
        return new Promise((_resolve, reject) =>
            setTimeout(() => reject(new Error('adapter timeout')), options.timeout),
        );
    });
    const { live } = mountPolling();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(5000);
    void live.retryStatus();
    await vi.advanceTimersByTimeAsync(54999);
    expect(live.historyPhase.value).toBe('loading');
    expect(live.statusPhase.value).toBe('loading');
    await vi.advanceTimersByTimeAsync(1);
    expect(live.historyPhase.value).toBe('error');
    expect(live.statusPhase.value).toBe('loading');
    await vi.advanceTimersByTimeAsync(4999);
    expect(live.statusPhase.value).toBe('loading');
    await vi.advanceTimersByTimeAsync(1);
    expect(live.statusPhase.value).toBe('error');
    expect(requestJson.mock.calls.every(([, options]) => options.timeout === 60000)).toBe(true);
});
