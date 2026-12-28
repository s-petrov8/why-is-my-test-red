/**
 * Builds a small website from the analyses of several failed builds: a page for
 * each report, as report-page.ts draws it, and a list of them with the newest
 * build first. From each analysis it reads only report.json, checks it against
 * its schema and draws the page anew, so nothing else can get on the site.
 *
 * Usage: node skills/failure-analyser/scripts/report-site.ts <analyses> <site>
 *
 * <analyses> has a folder for each run of the analysing workflow, named by its
 * run id, which holds that run's artifact, analysis-<run id of the failed build>.
 */
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    buildName,
    capital,
    cardId,
    headline,
    htmlPage,
    markup,
    oldestFirst,
    pageAround,
    reportErrors,
    when,
    type Html,
    type Report,
} from './report-page.ts';

const INDEX = 'index.html';

/** The most causes the list names for one build. */
const NAMED_CAUSES = 4;

/** Names the page of a report. */
export function pageName({ failing_build }: Report): string {
    return `${failing_build.run_id}.html`;
}

/** Reads one analysis, or says why its report can't go on the site. */
function readAnalysis(folder: string): Report | string {
    const file = path.join(folder, 'report.json');
    if (!existsSync(file)) return 'it has no report';
    // The workflow leaves this file when the answer broke a rule.
    if (existsSync(path.join(folder, 'answer-check.txt'))) {
        return 'its answer broke a rule';
    }
    let report: unknown;
    try {
        report = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return 'its report is not JSON';
    }
    const [error] = reportErrors(report);
    if (error !== undefined) return `its report breaks the schema: ${error}`;
    const checked = report as Report;
    const build = checked.failing_build.run_id;
    return path.basename(folder) === `analysis-${build}`
        ? checked
        : `its report is on another build, ${build}`;
}

/**
 * Reads the newest usable report of each build.
 * @param root - the folder with the analyses
 * @returns the reports, newest build first, and why others were left out
 */
export function readReports(root: string): {
    reports: Report[];
    skipped: string[];
} {
    const reports = new Map<number, Report>();
    const skipped: string[] = [];
    const runs = readdirSync(root)
        .filter((name) => /^\d+$/.test(name))
        .sort((a, b) => Number(b) - Number(a));
    for (const run of runs) {
        const names = readdirSync(path.join(root, run)).filter((name) =>
            /^analysis-\d+$/.test(name)
        );
        for (const name of names) {
            const report = readAnalysis(path.join(root, run, name));
            if (typeof report === 'string') {
                skipped.push(`${run}/${name}: ${report}`);
            } else if (!reports.has(report.failing_build.run_id)) {
                reports.set(report.failing_build.run_id, report);
            }
        }
    }
    return {
        reports: [...reports.values()].sort(
            (a, b) => b.failing_build.run_id - a.failing_build.run_id
        ),
        skipped,
    };
}

/** Lists a build's causes, each a link to its card. */
function causesHtml(report: Report): Html {
    const groups = oldestFirst(report.groups);
    if (groups.length === 0) return markup`<p>Failed outside the tests</p>`;
    const page = pageName(report);
    // One cause more is not worth a line that says so.
    const named =
        groups.length > NAMED_CAUSES + 1 ? NAMED_CAUSES : groups.length;
    const items = groups
        .slice(0, named)
        .map(
            (group, row) =>
                markup`<li><a href="${page}#${cardId(row)}">${headline(group)}</a></li>`
        );
    if (groups.length > named) {
        const more = String(groups.length - named);
        items.push(markup`<li>and <a href="${page}">${more} more</a></li>`);
    }
    return markup`<ul class="causes">${items}</ul>`;
}

/** Draws the list of the reports, in the order they come in. */
export function indexPage(reports: Report[]): string {
    const { repo } = reports[0];
    const builds = reports.map((report) => {
        const { created_at } = report.failing_build;
        return markup`<li class="card"><div class="head"><h2><a href="${pageName(report)}">${capital(buildName(report.failing_build))}</a></h2><span class="verdict">${created_at === null ? '' : when(created_at)}</span></div>
${causesHtml(report)}</li>
`;
    });
    return pageAround(
        `Failed builds of ${repo}`,
        markup`<h1>Failed builds of <a href="https://github.com/${repo}">${repo}</a></h1>
<ul class="builds">
${builds}</ul>
`
    );
}

function main(argv: string[]): number {
    const [root, site] = argv;
    if (argv.length !== 2 || argv.some((arg) => arg.startsWith('--'))) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/report-site.ts <analyses> <site>\n'
        );
        return 2;
    }
    if (!existsSync(root)) {
        process.stderr.write(`${root} is not there.\n`);
        return 2;
    }
    const { reports, skipped } = readReports(root);
    for (const reason of skipped) process.stdout.write(`Left out ${reason}\n`);
    if (reports.length === 0) {
        process.stdout.write('There is no report for a site.\n');
        return 0;
    }
    mkdirSync(site, { recursive: true });
    for (const report of reports) {
        const file = pageName(report);
        writeFileSync(path.join(site, file), htmlPage(report, INDEX));
        process.stdout.write(`${file}: ${buildName(report.failing_build)}\n`);
    }
    writeFileSync(path.join(site, INDEX), indexPage(reports));
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
