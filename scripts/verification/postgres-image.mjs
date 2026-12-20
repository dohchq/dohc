// JavaScript workers start PostgreSQL before the engine is built, so shared preparation gets the
// image once and hands it on in a small artifact of its own. It comes from GitHub's cache, which
// only the Warm Postgres image workflow on main writes, or from one pull when that cache is empty.
// A worker that cannot load it pulls the image itself, as every worker did before.
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { run } from "./process.mjs";

// The Docker Official Image from ECR, so parallel workers don't share Docker Hub limits.
export const POSTGRES_IMAGE = "public.ecr.aws/docker/library/postgres:17-alpine";
export const POSTGRES_IMAGE_ARTIFACT = "postgres-image";
export const POSTGRES_IMAGE_ARCHIVE = "postgres-image.tar.zst";
// Shared preparation uploads the image within its first minute. Past this, pulling is quicker.
export const POSTGRES_IMAGE_WAIT_MINUTES = 3;

// ECR Public allows one unauthenticated image pull a second from each runner address, and other
// pulls from that address count too. Of 29 sampled workers it limited, a retry 3 to 10 s later
// pulled in 17; the other 12 were still limited. The waits grow, each scaled at random to between
// half and all of its value so concurrent workers spread out, and add at most a minute to a job
// that may take 25. A runner whose address used ECR Public's 500 GB a month ("Data limit
// exceeded") cannot pull until the month ends, so that fails at once.
export const POSTGRES_PULL_WAITS_SECONDS = [5, 10, 15, 30];

// Runs pull(attempt) until it stops failing on the registry's per-second limit.
export async function retryRateLimitedPull(
  pull,
  wait = (ms) => new Promise((done) => setTimeout(done, ms)),
) {
  const tries = POSTGRES_PULL_WAITS_SECONDS.length + 1;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await pull(attempt);
    } catch (error) {
      if (!error.commandExitFailure || !error.stderr?.includes("toomanyrequests: Rate exceeded"))
        throw error;
      if (attempt === tries) {
        console.warn(
          `Postgres image pull still rate limited after ${tries} tries over ${Math.round(waited)} s.`,
        );
        throw error;
      }
      const seconds = POSTGRES_PULL_WAITS_SECONDS[attempt - 1] * (0.5 + Math.random() / 2);
      console.warn(
        `Postgres image pull rate limited: the registry allows 1 unauthenticated pull a second. Try ${attempt} of ${tries} failed; trying again in ${seconds.toFixed(1)} s.`,
      );
      await wait(seconds * 1000);
      waited += seconds;
    }
  }
}

async function imageId(command) {
  const { stdout } = await command(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", POSTGRES_IMAGE],
    { timeoutMs: 30_000 },
  );
  const id = stdout.trim().replace(/^sha256:/u, "");
  if (!/^[a-f0-9]{64}$/u.test(id))
    throw new Error(`Docker reported no image ID for ${POSTGRES_IMAGE}.`);
  return id;
}

// Pulls the image and returns its ID, which names the cached copy.
export async function pullPostgresImage(directory, command = run) {
  mkdirSync(directory, { recursive: true });
  await retryRateLimitedPull((attempt) =>
    command("docker", ["pull", "--quiet", POSTGRES_IMAGE], {
      log: join(directory, `pull-${attempt}.log`),
      timeoutMs: 300_000,
    }),
  );
  return imageId(command);
}

export async function savePostgresImage(directory, command = run) {
  const tar = join(directory, "postgres-image.tar");
  await command("docker", ["save", "--output", tar, POSTGRES_IMAGE], { timeoutMs: 300_000 });
  await command(
    "zstd",
    ["-T0", "-3", "-q", "-f", "--rm", tar, "-o", join(directory, POSTGRES_IMAGE_ARCHIVE)],
    {
      timeoutMs: 300_000,
    },
  );
}

// Shared preparation: keep a restored copy, or pull once. The cache key the copy was restored
// under ends in its image ID, which workers check after loading it. A failure here costs nothing
// beyond today, because each worker then pulls for itself.
export async function packPostgresImage(
  directory,
  { command = run, cacheKey = process.env.POSTGRES_IMAGE_CACHE_KEY } = {},
) {
  mkdirSync(directory, { recursive: true });
  const archive = join(directory, POSTGRES_IMAGE_ARCHIVE);
  let source = "cache",
    id = existsSync(archive) ? cacheKey?.match(/-([a-f0-9]{64})$/u)?.[1] : undefined;
  try {
    if (!id) {
      rmSync(archive, { force: true });
      source = "registry";
      id = await pullPostgresImage(directory, command);
      await savePostgresImage(directory, command);
    }
    writeFileSync(join(directory, "id.txt"), `${id}\n`);
    console.log(`Handing the workers Postgres image ${id} from the ${source}.`);
  } catch (error) {
    rmSync(archive, { force: true });
    source = `unavailable: ${error.message}`;
    console.warn(`Could not get the Postgres image, so each worker pulls it: ${error.message}`);
  }
  writeFileSync(join(directory, "source.txt"), `${source}\n`);
  return source;
}

// Workers: load the image shared preparation handed on, so starting PostgreSQL needs no pull.
export async function receivePostgresImage(output, { wait, command = run, now = Date.now } = {}) {
  const startedAt = now();
  const temporary = mkdtempSync(join(tmpdir(), "dohc-postgres-image-"));
  const zip = join(temporary, "artifact.zip"),
    archive = join(temporary, POSTGRES_IMAGE_ARCHIVE);
  const seconds = () => ((now() - startedAt) / 1000).toFixed(1);
  try {
    await wait("js", {
      artifact: POSTGRES_IMAGE_ARTIFACT,
      minutes: POSTGRES_IMAGE_WAIT_MINUTES,
      download: (response) => pipeline(Readable.fromWeb(response.body), createWriteStream(zip)),
    });
    await command("unzip", ["-o", "-q", zip, "-d", temporary], {
      log: join(output, "postgres-image-unzip.log"),
    });
    const source = readFileSync(join(temporary, "source.txt"), "utf8").trim();
    if (!existsSync(archive)) throw new Error(`shared preparation had none (${source})`);
    // Streamed, so the 270 MB tar never lands on a disk the worker's other setup is busy with.
    await command(
      "bash",
      ["-o", "pipefail", "-c", 'zstd -dc "$1" | docker load --quiet', "load", archive],
      {
        log: join(output, "postgres-image-load.log"),
        timeoutMs: 120_000,
      },
    );
    const expected = readFileSync(join(temporary, "id.txt"), "utf8").trim();
    const loaded = await imageId(command);
    if (loaded !== expected) {
      await command("docker", ["image", "rm", "--force", POSTGRES_IMAGE], { timeoutMs: 60_000 });
      throw new Error(`it loaded image ${loaded}, not the ${expected} it was handed`);
    }
    console.log(
      `Loaded the Postgres image shared preparation got from the ${source} in ${seconds()} s.`,
    );
    return source;
  } catch (error) {
    console.warn(
      `No Postgres image from shared preparation after ${seconds()} s, so this worker pulls it: ${error.message}`,
    );
    return "worker pull";
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [mode, directory] = process.argv.slice(2);
  const actions = {
    pack: () => packPostgresImage(directory),
    // The warm workflow names the cached copy by the image it pulled, then saves it if new.
    pull: async () => {
      const id = await pullPostgresImage(directory);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `id=${id}\n`);
      console.log(`${POSTGRES_IMAGE} is ${id}.`);
    },
    save: () => savePostgresImage(directory),
  };
  if (!actions[mode] || !directory) {
    console.error("Usage: node scripts/verification/postgres-image.mjs pack|pull|save <directory>");
    process.exitCode = 2;
  } else
    actions[mode]().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
