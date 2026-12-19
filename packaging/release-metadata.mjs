import { createHash } from 'node:crypto';
import { join } from 'node:path';
import semver from 'semver';
import { fileProof, plainFile, writeImmutable } from './release-io.mjs';
import { updaterContract } from './release-signatures.mjs';
import { DEFAULT_DESKTOP_EDITION, desktopEdition, editionForApplication } from './desktop-edition.mjs';

const OFFICIAL_PUBLIC_RELEASE_ORIGINS = Object.freeze({
  domestic: 'https://klaus-ai.cn',
  international: 'https://klaus-ai.site',
});

function isOfficialPublicRelease(edition, origin) {
  return (edition.id === 'domestic' || edition.id === 'international')
    && (origin === OFFICIAL_PUBLIC_RELEASE_ORIGINS.domestic || origin === OFFICIAL_PUBLIC_RELEASE_ORIGINS.international);
}

export function parseReleaseHttpsOrigin(raw, label = 'Release origin') {
  const base = new URL(raw);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error(`${label} must be an HTTPS origin without a path or credentials`);
  }
  return base;
}

export function releaseIdentity({ platform, arch, version, channel, origin, edition: id = DEFAULT_DESKTOP_EDITION }) {
  const edition = desktopEdition(id);
  const contract = updaterContract();
  const base = parseReleaseHttpsOrigin(origin ?? edition.serverUrl, 'Release origin');
  const officialPublic = isOfficialPublicRelease(edition, base.origin);
  const routeSuffix = `${channel}/${platform}/${arch}/${version}`;
  const officialFeedPrefix = edition.id === 'international'
    ? '/releases/unified-transition/electron'
    : '/releases/unified/electron';
  const feedUrl = officialPublic
    ? `${base.origin}${officialFeedPrefix}/${routeSuffix}`
    : `${base.origin}/releases/electron/${routeSuffix}`;
  const feeds = officialPublic
    ? {
        domestic: `${OFFICIAL_PUBLIC_RELEASE_ORIGINS.domestic}${officialFeedPrefix}/${routeSuffix}`,
        international: `${OFFICIAL_PUBLIC_RELEASE_ORIGINS.international}${officialFeedPrefix}/${routeSuffix}`,
      }
    : undefined;
  const acceptedApplications = officialPublic && edition.id === 'international'
    ? [edition.application, desktopEdition('domestic').application]
    : undefined;
  contract.productionPolicy({
    application: edition.application,
    ...(acceptedApplications ? { acceptedApplications } : {}),
    platform,
    arch,
    currentVersion: version,
    channel,
    feedUrl,
    ...(feeds ? { feeds } : {}),
  });
  if (channel === 'stable' && semver.prerelease(version)) throw new Error('Stable releases cannot have a prerelease version');
  return {
    schemaVersion: 1,
    application: edition.application,
    ...(acceptedApplications ? { acceptedApplications } : {}),
    framework: 'electron',
    platform,
    arch,
    version,
    channel,
    feedUrl,
    ...(feeds ? { feeds } : {}),
  };
}

export async function signedJson(file, value, signer) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  await writeImmutable(file, bytes, 0o600);
  const signature = await signer.sign(file);
  updaterContract().verifyMinisign(bytes, signature, signer.key);
  await writeImmutable(`${file}.sig`, `${signature}\n`);
  return { envelope: { payload: bytes.toString('base64'), signature }, payloadSha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function createInstalledPolicy({ identity, teamId, publisher, windowsAuthenticode, directory, resources, signer }) {
  const { feedUrl, feeds, acceptedApplications, ...fields } = identity;
  const value = {
    ...fields,
    ...(acceptedApplications ? { acceptedApplications } : {}),
    kind: 'installed-update-policy',
    installer: fields.platform === 'darwin' ? 'mac-zip' : 'nsis',
    feedUrl,
    ...(feeds ? { feeds } : {}),
    ...(fields.platform === 'darwin' ? { teamId } : windowsAuthenticode === undefined ? { publisher } : { windowsAuthenticode, ...(publisher === undefined ? {} : { publisher }) }),
  };
  const result = await signedJson(join(directory, 'installed-policy.json'), value, signer);
  updaterContract().parseInstalledUpdateConfiguration(result.envelope, identity, signer.key);
  await writeImmutable(join(resources, 'electron-update.json'), `${JSON.stringify(result.envelope)}\n`);
  return result.envelope;
}

function validArtifactProof(proof, label) {
  if (!proof || typeof proof !== 'object') throw new Error(`Missing ${label} artifact proof`);
  plainFile(proof.file);
  if (!Number.isSafeInteger(proof.size) || proof.size <= 0 || proof.size > 2 * 1024 ** 3) {
    throw new Error(`Invalid ${label} artifact size`);
  }
  if (typeof proof.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(proof.sha256)) {
    throw new Error(`Invalid ${label} artifact SHA-256`);
  }
  if (updaterContract().strictBase64(proof.sha512).length !== 64) {
    throw new Error(`Invalid ${label} artifact SHA-512`);
  }
  return { file: proof.file, size: proof.size, sha256: proof.sha256, sha512: proof.sha512 };
}

export async function createReleaseMetadata({ identity, artifact, download, directory, signer, artifactSignatures, artifactProofs, artifactOrigin, publishedAt = new Date(), lifetimeDays = 30 }) {
  if (!Number.isInteger(lifetimeDays) || lifetimeDays < 1 || lifetimeDays > 31) throw new Error('Release metadata lifetime must be 1 to 31 days');
  let update, manual, signature;
  if (!artifact && !download && artifactProofs) {
    if (!artifactSignatures?.update || !artifactSignatures?.download) {
      throw new Error('Metadata-only renewal requires pre-verified update and download signatures');
    }
    update = validArtifactProof(artifactProofs.update, 'update');
    manual = validArtifactProof(artifactProofs.download, 'download');
    signature = artifactSignatures.update;
  } else {
    update = await fileProof(artifact);
    manual = await fileProof(download);
    plainFile(update.file); plainFile(manual.file);
    signature = artifactSignatures?.update ?? await signer.sign(artifact);
    await updaterContract().verifyMinisignFile(artifact, signature, signer.key, update);
    await writeImmutable(`${artifact}.sig`, `${signature}\n`);
    if (download !== artifact) {
      const manualSignature = artifactSignatures?.download ?? await signer.sign(download);
      await updaterContract().verifyMinisignFile(download, manualSignature, signer.key, manual);
      await writeImmutable(`${download}.sig`, `${manualSignature}\n`);
    }
  }
  const { feedUrl, feeds: _feeds, acceptedApplications: _acceptedApplications, ...fields } = identity;
  const downloadOrigin = artifactOrigin
    ? parseReleaseHttpsOrigin(artifactOrigin, 'Release artifact origin').origin
    : new URL(feedUrl).origin;
  const value = { ...fields, kind: 'release', publishedAt: publishedAt.toISOString(), expiresAt: new Date(publishedAt.getTime() + lifetimeDays * 86_400_000).toISOString(),
    artifact: { kind: fields.platform === 'darwin' ? 'mac-zip' : 'nsis', url: `${downloadOrigin}/releases/desktop/artifact/${update.file}`, size: update.size, sha256: update.sha256, sha512: update.sha512, signature } };
  const edition = editionForApplication(identity.application);
  const metadataName = `${edition.artifactPrefix}-${fields.version}-${fields.channel}-${fields.platform}-${fields.arch}`;
  const result = await signedJson(join(directory, `${metadataName}.release.json`), value, signer);
  // Validate against an explicit earlier version, using the same parser as the installed app.
  const previous = '0.0.0-0';
  if (!semver.gt(fields.version, previous)) throw new Error('Release version must be newer than 0.0.0-0');
  updaterContract().parseReleaseEnvelope(result.envelope, { ...identity, currentVersion: previous, key: signer.key }, publishedAt.getTime());
  const envelopeFile = `${metadataName}-${result.payloadSha256.slice(0, 16)}.update.json`;
  await writeImmutable(join(directory, envelopeFile), `${JSON.stringify(result.envelope)}\n`);
  const envelope = await fileProof(join(directory, envelopeFile));
  const entry = { version: fields.version, envelopeFile, envelopeSha256: envelope.sha256,
    download: { file: manual.file, kind: fields.platform === 'darwin' ? 'dmg' : 'nsis', size: manual.size, sha256: manual.sha256 } };
  return { manifest: { schemaVersion: 2, framework: 'electron', edition: edition.id, application: edition.application, channels: { [fields.channel]: { platforms: { [`${fields.platform}-${fields.arch}`]: entry } } } }, release: value, entry };
}
