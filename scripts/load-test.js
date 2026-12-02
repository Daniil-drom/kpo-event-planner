import {check} from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import {Counter} from 'k6/metrics';

const baseUrl = (__ENV.BASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(baseUrl)) {
    throw new Error('Для нагрузочного теста укажите адрес локального стенда.');
}

const vus = 32;
const catalogue = '/api/events?city=helsinki&category=load-test';
const visits = '/api/visits';
const readRequests = new Counter('workload_reads');
const writeRequests = new Counter('workload_writes');
const loadTags = {phase: 'load'};
let visitId = null;
let visitUpdated = false;

export const options = {
    discardResponseBodies: true,
    maxRedirects: 0,
    setupTimeout: '2m',
    scenarios: {
        peak: {
            executor: 'constant-arrival-rate',
            rate: 26,
            timeUnit: '1s',
            duration: __ENV.LOAD_DURATION || '60s',
            gracefulStop: '10s',
            preAllocatedVUs: vus,
        },
    },
    thresholds: {
        'dropped_iterations': ['count==0'],
        'http_req_failed{phase:load}': ['rate==0'],
        'checks{phase:load}': ['rate==1'],
        'http_req_duration{operation:catalogue}': ['p(95)<=1000'],
        'http_req_duration{operation:card}': ['p(95)<=1000'],
        'http_req_duration{operation:schedule}': ['p(95)<=1000'],
        'http_req_duration{operation:create}': ['p(95)<=1000'],
        'http_req_duration{operation:update}': ['p(95)<=1000'],
        'http_req_duration{operation:delete}': ['p(95)<=1000'],
    },
};

function expectStatus(response, status, step) {
    if (response.status !== status) {
        throw new Error(step + ': ожидался HTTP ' + status + ', получен ' + response.status);
    }
}

function csrf(jar) {
    const response = http.get(baseUrl + '/api/auth/csrf',
        {jar, responseType: 'text', tags: {phase: 'setup'}});
    expectStatus(response, 200, 'Получение CSRF');
    return response.json();
}

function session(email) {
    const jar = new http.CookieJar();
    const password = 'load-test-password';
    const beforeLogin = csrf(jar);
    const headers = {[beforeLogin.headerName]: beforeLogin.token};
    const tags = {phase: 'setup'};
    const registration = http.post(baseUrl + '/api/auth/register', JSON.stringify({email, password}),
        {jar, headers: {...headers, 'Content-Type': 'application/json'}, tags});
    expectStatus(registration, 201, 'Регистрация тестового пользователя');
    const login = http.post(baseUrl + '/api/auth/login', {email, password}, {jar, headers, tags});
    expectStatus(login, 200, 'Вход тестового пользователя');
    const token = csrf(jar);
    const sessionId = jar.cookiesForURL(baseUrl + visits).JSESSIONID?.[0];
    if (!sessionId) throw new Error('Сервер не выдал cookie сессии.');
    return {sessionId, headerName: token.headerName, token: token.token};
}

export function setup() {
    const response = http.get(baseUrl + catalogue, {responseType: 'text', tags: {phase: 'setup'}});
    expectStatus(response, 200, 'Загрузка тестового каталога');
    const {items, totalPages} = response.json();
    if (!items.length) throw new Error('Загрузите scripts/load-test-fixtures.sql в тестовую БД.');

    const runId = Date.now() + '-' + Math.floor(Math.random() * 1e9);
    const accounts = Array.from({length: vus}, (_, index) =>
        session('load-test-' + runId + '-' + index + '@example.test'));
    const start = Date.now() + 86_400_000;
    return {
        accounts,
        eventIds: items.map((item) => item.id),
        totalPages,
        startAt: new Date(start).toISOString(),
        endAt: new Date(start + 3_600_000).toISOString(),
    };
}

function read(path, operation, name, account) {
    const response = http.get(baseUrl + path, {
        cookies: account ? {JSESSIONID: account.sessionId} : {},
        tags: {...loadTags, operation, name},
        timeout: '5s',
    });
    readRequests.add(1);
    check(response, {[operation + ': HTTP 200']: (result) => result.status === 200}, loadTags);
}

function write(method, path, operation, account, body) {
    const response = http.request(method, baseUrl + path, body === null ? null : JSON.stringify(body), {
        cookies: {JSESSIONID: account.sessionId},
        headers: {[account.headerName]: account.token, 'Content-Type': 'application/json'},
        tags: {...loadTags, operation, name: visitId ? visits + '/:id' : visits},
        responseType: method === 'POST' ? 'text' : 'none',
        timeout: '5s',
    });
    writeRequests.add(1);
    return response;
}

function writeVisit(data, account, eventId) {
    if (visitId === null) {
        const response = write('POST', visits, 'create', account, {eventId, status: 'WANT_TO_VISIT'});
        if (check(response, {'create: HTTP 201 and visit ID': (r) => r.status === 201 && !!r.json('id')}, loadTags)) {
            visitId = response.json('id');
        }
        return;
    }

    const path = visits + '/' + visitId;
    if (!visitUpdated) {
        const response = write('PATCH', path, 'update', account,
            {status: 'PLANNED', startAt: data.startAt, endAt: data.endAt});
        visitUpdated = check(response, {'update: HTTP 200': (r) => r.status === 200}, loadTags);
        return;
    }

    const response = write('DELETE', path, 'delete', account, null);
    if (check(response, {'delete: HTTP 204': (r) => r.status === 204}, loadTags)) {
        visitId = null;
        visitUpdated = false;
    }
}

export default function (data) {
    const iteration = exec.scenario.iterationInTest;
    const slot = iteration % 11;
    const account = data.accounts[exec.vu.idInTest - 1];
    const eventId = data.eventIds[iteration % data.eventIds.length];

    if (slot === 0) writeVisit(data, account, eventId);
    else if (slot <= 6) read(catalogue + '&page=' + (iteration % data.totalPages), 'catalogue', '/api/events');
    else if (slot <= 8) read('/api/events/' + eventId, 'card', '/api/events/:id');
    else read(visits, 'schedule', visits, account);
}
