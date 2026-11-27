#!/usr/bin/env node
/**
 * Собирает статистику «неохоты» основной модели звать `delegate_think` по
 * журналам DSH-сессий и печатает причины, по которым эскалация не случилась.
 *
 * Почему отдельный скрипт, а не `delegate_io_status`: счётчики плагина живут
 * в памяти Host-процесса и обнуляются при перезапуске, а вопросы к истории
 * («сколько раз модель прошла мимо мыслителя») требуют чтения самих журналов.
 * Журнал — zstd-сжатый JSONL (`session.v4.jsonl.zstd`), по одному событию в
 * строке.
 *
 * Запуск (node из runtime DSH, если в PATH его нет):
 *
 *   node tools/think-stats.mjs
 *   node tools/think-stats.mjs --dir <каталог сессий> --json
 *
 * Скрипт ничего не пишет на диск.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createZstdDecompress, constants as zlibConstants } from 'node:zlib';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const dirArg = args.indexOf('--dir');
const root = dirArg >= 0 ? args[dirArg + 1] : join(homedir(), '.dsh', 'sessions');

/** Событие `tool/call` в формате журнала: имя инструмента лежит в `data.name`. */
function toolName(event) {
	return event?.type === 'tool/call' ? event.data?.name ?? event.name : undefined;
}

/** Магические байты zstd-фрейма: по ним файл режется на кадры. */
const MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

/** Все файлы журналов сессий под каталогом, с временем изменения. */
function* walk(dir) {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		const stats = statSync(path);
		if (stats.isDirectory()) yield* walk(path);
		else if (entry.endsWith('.zstd')) yield { path, mtime: stats.mtime };
	}
}

/**
 * Распаковывает журнал целиком.
 *
 * Почему не один вызов `zstdDecompressSync`: журнал дописывается по мере хода,
 * и на диске это **конкатенация** zstd-фреймов — заголовок `28 b5 2f fd`
 * встречается сотни раз (593 в журнале на 2.2 МБ). Однократная распаковка
 * отдаёт только первый фрейм, то есть единственную строку `{"type":"session"}`,
 * и вся статистика выходит нулевой. Потоковый декодер тоже останавливается на
 * конце первого кадра. Поэтому файл режется по заголовкам, и каждый фрейм
 * распаковывается отдельно.
 *
 * @param {string} path файл `session.v4.jsonl.zstd`.
 * @returns {string} склеенный JSONL.
 */
function decode(path) {
	const buffer = readFileSync(path);
	const magic = Buffer.from(MAGIC);
	/** @type {number[]} смещения заголовков фреймов. */
	const frames = [];
	for (let at = buffer.indexOf(magic); at >= 0; at = buffer.indexOf(magic, at + magic.length)) frames.push(at);
	let text = '';
	frames.forEach((start, index) => {
		const frame = buffer.subarray(start, index + 1 < frames.length ? frames[index + 1] : buffer.length);
		// Свежий декодер на кадр: `ZSTD_e_end` закрывает поток, и повторное
		// использование одного экземпляра на следующем кадре не гарантировано.
		const decoder = createZstdDecompress();
		try {
			text += decoder._processChunk(frame, zlibConstants.ZSTD_e_end | zlibConstants.ZSTD_e_flush).toString('utf8');
		} catch (error) {
			// Один испорченный фрейм (обрыв записи) не должен прятать остальные.
			text += `\n{"type":"decode/error","frame":${index},"message":${JSON.stringify(error.message)}}\n`;
		}
	});
	return text;
}

/** События одного журнала; битые строки пропускаются, а не роняют разбор. */
function* events(path) {
	const text = decode(path);
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		try {
			yield JSON.parse(line);
		} catch {
			// Обрыв записи на последней строке — штатное дело для живого журнала.
		}
	}
}

const POST = /\[delegate-io: post-step (\d+) · (\d+) delegated calls · (\d+) failures · turn ([^\]]+)\]/;
const GATE_TOOL = /has failed (\d+) times in a row/;
const GATE_OVERALL = /(\d+) delegated calls have failed with different errors/;

/**
 * Сырые события одного журнала для отладки разбора: какие имена инструментов
 * реально встречаются в `tool/call` и что лежит в `request/header`.
 *
 * @param {string} path файл журнала.
 */
function dump(path) {
	const counts = new Map();
	const samples = [];
	for (const event of events(path)) {
		const name = toolName(event);
		if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
		if (event.type === 'request/header') samples.push(event);
	}
	const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	console.log(JSON.stringify({ tools: sorted, headerEvents: samples.length, lastHeader: samples.at(-1) }, null, 2));
}

/**
 * Разбирает один журнал и складывает счётчики хода. * «Пережил» гейт считается по событию, в которое плагин дописал подсказку, —
 * `tool/result` или `tool/call` с текстом `[delegate-io:`. Считать по сырому
 * JSON нельзя: подсказка цитируется в следующих запросах, и один сбой
 * учитывался бы повторно. «Выключенный мыслитель» — единственная подсказка,
 * которая появляется только при `thinkEnabled: false`, поэтому её число и есть
 * счётчик «шли мимо выключенного инструмента».
 */
function analyse(path) {
	const report = {
		session: basename(dirname(path)),
		mtime: statSync(path).mtime.toISOString(),
		thinkCalls: 0,
		thinkFailures: 0,
		telemetryLines: 0,
		maxPostStep: 0,
		gateTool: 0,
		gateOverall: 0,
		headerHasThink: false,
		thinkOffHints: 0,
	};
	const gated = new Set();
	for (const event of events(path)) {
		const raw = JSON.stringify(event);
		if (toolName(event) === 'delegate_think') report.thinkCalls += 1;
		if (raw.includes('the thinking worker is switched off')) report.thinkOffHints += 1;
		if (raw.includes('replied without a valid decision object')) report.thinkFailures += 1;
		const post = POST.exec(raw);
		if (post) {
			report.telemetryLines += 1;
			report.maxPostStep = Math.max(report.maxPostStep, Number(post[1]));
		}
		const isHint = event.type === 'tool/result' || event.type === 'tool/call' || event.type === 'user/message';
		if (isHint && gated.size < 10000) {
			const key = `${event.seq}`;
			if (GATE_TOOL.test(raw) && !gated.has(key)) {
				gated.add(key);
				report.gateTool += 1;
			}
			if (GATE_OVERALL.test(raw) && !gated.has(`${key}-all`)) {
				gated.add(`${key}-all`);
				report.gateOverall += 1;
			}
		}
		if (event.type === 'request/header' && raw.includes('"delegate_think"')) report.headerHasThink = true;
	}
	return report;
}

if (args.includes('--spark')) {
	spark();
	process.exit(0);
}

/**
 * Печатает корневые сессии по дням: на графике видно, что почти весь объём
 * телеметрии и подсказок приходится на дни, когда `thinkEnabled` был выключен.
 * Дочерние сессии воркеров отбрасываются: у них есть `parentSession`.
 */function spark() {
	/** @type {Map<string, {sessions: number, calls: number, telemetry: number, off: number, gates: number, root: number}>} */
	const days = new Map();
	for (const { path } of walk(root)) {
		let report;
		let isChild = false;
		try {
			for (const event of events(path)) {
				if (event.type === 'session') {
					isChild = event.parentSession !== undefined;
					break;
				}
			}
			report = analyse(path);
		} catch {
			continue;
		}
		const day = report.mtime.slice(0, 10);
		const bucket = days.get(day) ?? { sessions: 0, calls: 0, telemetry: 0, off: 0, gates: 0, root: 0 };
		bucket.sessions += 1;
		if (!isChild) {
			bucket.root += 1;
			bucket.calls += report.thinkCalls;
			bucket.telemetry += report.telemetryLines;
			bucket.off += report.thinkOffHints;
			bucket.gates += report.gateTool + report.gateOverall;
		}
		days.set(day, bucket);
	}
	const bar = (value, max) => '█'.repeat(max === 0 ? 0 : Math.round((value / max) * 30));
	const list = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0]));
	const maxTelemetry = Math.max(...list.map(([, b]) => b.telemetry), 1);
	console.log('day         root  think  telemetry              off-thinker-hints  gates');
	for (const [day, b] of list) {
		console.log(
			`${day}  ${String(b.root).padStart(4)}  ${String(b.calls).padStart(5)}  ${String(b.telemetry).padStart(4)} ${bar(b.telemetry, maxTelemetry).padEnd(30)}  ${String(b.off).padStart(4)}  ${String(b.gates).padStart(4)}`,
		);
	}
}

const rows = [];
if (args.includes('--dump')) {
	dump(args[args.indexOf('--dump') + 1]);
	process.exit(0);
}
for (const { path } of walk(root)) {
	try {
		rows.push(analyse(path));
	} catch (error) {
		rows.push({ session: basename(dirname(path)), error: error.message });
	}
}
rows.sort((a, b) => String(a.mtime).localeCompare(String(b.mtime)));

if (jsonOut) {
	process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
	process.exit(0);
}

const header = ['session', 'at', 'think', 'post', 'gateTool', 'gateAll', 'thinkOff', 'header'];console.log(header.map((h, i) => (i < 2 ? h.padEnd(i ? 12 : 46) : h.padStart(8))).join(' '));
for (const r of rows) {
	if (r.error) {
		console.log(`${r.session.padEnd(46)} <unreadable: ${r.error}>`);
		continue;
	}
	console.log([
		r.session.padEnd(46),
		r.mtime.slice(5, 16).padEnd(12),
		String(r.thinkCalls).padStart(8),
		String(r.telemetryLines).padStart(8),
		String(r.gateTool).padStart(8),
		String(r.gateOverall).padStart(8),
		String(r.thinkOffHints).padStart(8),
		` ${r.headerHasThink ? 'think-in-header' : ''}`,
	].join(' '));
}

const good = rows.filter((r) => !r.error);
const sum = (key) => good.reduce((acc, r) => acc + (r[key] || 0), 0);
console.log('');
console.log(`sessions: ${good.length}`);
console.log(`delegate_think calls: ${sum('thinkCalls')}  (failed replies: ${sum('thinkFailures')})`);
console.log(`post-step telemetry lines: ${sum('telemetryLines')}`);
console.log(`gate hints (applied to a result): tool-repeat ${sum('gateTool')}, overall ${sum('gateOverall')}`);console.log(`"thinker is switched off" hint occurrences: ${sum('thinkOffHints')}`);
console.log(`sessions where request/header carried delegate_think: ${good.filter((r) => r.headerHasThink).length}/${good.length}`);
