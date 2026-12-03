import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { requestJson } from '../../shared/api/client';
import { formatTimestamp } from './timeSeries';

const interval = 60000;
const terminalStatuses = [401, 403, 404, 410, 419];
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function useDeviceTelemetry({
    url,
    deviceKey,
    initialStatus = () => ({}),
    initialPoints = () => [],
    initialLoaded = () => true,
}) {
    const status = ref(initialStatus());
    const points = ref(initialPoints());
    const latestReading = ref(null);
    const refreshedAt = ref(null);
    const hidden = ref(document.hidden);
    const stopped = ref(false);
    let mounted = false;

    function channel(name) {
        return {
            name,
            phase: ref(initialLoaded() ? 'success' : 'idle'),
            loaded: ref(initialLoaded()),
            error: ref(''),
            controller: null,
            timer: null,
            generation: 0,
            nextAt: 0,
        };
    }
    const statusSection = channel('status');
    const historySection = channel('history');
    const sections = [statusSection, historySection];

    function cancel(section) {
        clearTimeout(section.timer);
        section.generation++;
        section.controller?.abort();
        section.controller = null;
    }
    function stop() {
        stopped.value = true;
        for (const section of sections) {
            cancel(section);
            section.phase.value = 'stopped';
            section.error.value = 'Access changed. Refresh this page to restore access.';
        }
    }
    function schedule(section) {
        clearTimeout(section.timer);
        if (!mounted || hidden.value || stopped.value || !url() || section.controller) return;
        section.timer = setTimeout(
            () => refresh(section),
            Math.max(0, section.nextAt - Date.now()),
        );
    }
    function validateStatus(payload) {
        if (
            !object(payload?.status) ||
            typeof payload.status.Updated !== 'string' ||
            !Object.hasOwn(payload, 'latest_reading')
        )
            throw new Error('Invalid status response');
        const latest = payload.latest_reading;
        if (latest === null) {
            if (payload.status.Updated !== 'N/A') throw new Error('Missing reading identity');
        } else if (
            !object(latest) ||
            !Number.isInteger(latest.id) ||
            latest.id <= 0 ||
            !Number.isFinite(latest.epoch_ms) ||
            typeof latest.timestamp !== 'string' ||
            !Number.isFinite(Date.parse(latest.timestamp)) ||
            payload.status.Updated === 'N/A'
        )
            throw new Error('Invalid reading identity');
    }
    function validateHistory(payload) {
        if (
            !object(payload?.graph) ||
            !Array.isArray(payload.graph.points) ||
            payload.graph.points.some(
                (point) =>
                    !object(point) ||
                    !Number.isInteger(point.id) ||
                    !Number.isFinite(point.epoch_ms) ||
                    !Number.isFinite(Date.parse(point.timestamp)),
            )
        )
            throw new Error('Invalid history response');
    }
    async function refresh(section) {
        if (!mounted || hidden.value || stopped.value || !url() || section.controller) return;
        clearTimeout(section.timer);
        const current = ++section.generation;
        const controller = new AbortController();
        section.controller = controller;
        section.phase.value = 'loading';
        section.error.value = '';
        try {
            const endpoint = new URL(url(), window.location.origin);
            if (endpoint.origin !== window.location.origin)
                throw new Error('Invalid telemetry origin');
            endpoint.searchParams.set('section', section.name);
            const payload = await requestJson(endpoint.pathname + endpoint.search, {
                signal: controller.signal,
                timeout: 60000,
            });
            if (!mounted || current !== section.generation) return;
            if (section.name === 'status') {
                validateStatus(payload);
                status.value = payload.status;
                latestReading.value = payload.latest_reading;
                section.phase.value = payload.latest_reading === null ? 'empty' : 'success';
            } else {
                validateHistory(payload);
                points.value = payload.graph.points;
                refreshedAt.value = Date.now();
                section.phase.value = points.value.length ? 'success' : 'empty';
            }
            section.loaded.value = true;
        } catch (error) {
            if (!mounted || current !== section.generation || error.name === 'AbortError') return;
            if (terminalStatuses.includes(error.status)) stop();
            else {
                section.phase.value = 'error';
                section.error.value =
                    'Could not load ' +
                    (section.name === 'status' ? 'latest reading' : 'history') +
                    (section.loaded.value
                        ? '. Showing the last available data.'
                        : '. No data is available yet.');
            }
        } finally {
            if (current === section.generation) {
                section.controller = null;
                section.nextAt = Date.now() + interval;
                schedule(section);
            }
        }
    }
    function visibilityChanged() {
        hidden.value = document.hidden;
        for (const section of sections) {
            if (hidden.value) {
                cancel(section);
                if (section.phase.value === 'loading')
                    section.phase.value = section.loaded.value ? 'success' : 'idle';
            } else schedule(section);
        }
    }
    function reset() {
        for (const section of sections) {
            cancel(section);
            section.loaded.value = initialLoaded();
            section.phase.value = initialLoaded() ? 'success' : 'idle';
            section.error.value = '';
            section.nextAt = Date.now();
        }
        status.value = initialStatus();
        points.value = initialPoints();
        latestReading.value = null;
        refreshedAt.value = null;
        if (mounted && !hidden.value && !stopped.value)
            sections.forEach((section) => void refresh(section));
    }
    watch([url, deviceKey], reset);
    onMounted(() => {
        mounted = true;
        document.addEventListener('visibilitychange', visibilityChanged);
        window.addEventListener('session:expired', stop);
        reset();
    });
    onBeforeUnmount(() => {
        mounted = false;
        sections.forEach(cancel);
        document.removeEventListener('visibilitychange', visibilityChanged);
        window.removeEventListener('session:expired', stop);
    });
    const message = computed(() => {
        if (!url()) return '';
        if (stopped.value) return 'Automatic updates stopped. Refresh this page to restore access.';
        if (hidden.value) return 'Automatic updates pause while this tab is hidden.';
        return refreshedAt.value === null
            ? 'Readings update automatically every minute.'
            : `Readings checked ${formatTimestamp(refreshedAt.value)}. Updates every minute.`;
    });
    return {
        status,
        points,
        latestReading,
        refreshedAt,
        message,
        stopped,
        statusPhase: statusSection.phase,
        historyPhase: historySection.phase,
        statusLoaded: statusSection.loaded,
        historyLoaded: historySection.loaded,
        statusError: statusSection.error,
        historyError: historySection.error,
        retryStatus: () => refresh(statusSection),
        retryHistory: () => refresh(historySection),
    };
}
