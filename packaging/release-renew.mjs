import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { bytesProof, indexEntries, mergeReleaseIndexes, parseRemoteIndex, receiptName, verifyReleaseEntry } from './release-index.mjs';
import { fileProof, privateDirectory, writeImmutable } from './release-io.mjs';
import { createReleaseMetadata, releaseIdentity } from './release-metadata.mjs';
import { createProductionSigner } from './release-signatures.mjs';
import { DEFAULT_DESKTOP_EDITION, desktopEdition, indexEdition } from './desktop-edition.mjs';

function isSubdomainOrigin(candidateOrigin, parentOrigin) {
  const candidateHost = new URL(candidateOrigin).hostname.toLowerCase();
  const parentHost = new URL(parentOrigin).hostname.toLowerCase();
  return candidateHost !== parentHost && candidateHost.endsWith(`.${parentHost}`);
}

function resolveRenewalOrigins({ release, edition, origin, artifactOrigin }) {
  const previousArtifactOrigin = new URL(release.artifact.url).origin;
  if (origin !== undefined) {
    return {
      feedOrigin: origin,
      artifactOrigin: artifactOrigin ?? origin,
    };
  }
  const feedOrigin = isSubdomainOrigin(previousArtifactOrigin, edition.serverUrl)
    ? edition.serverUrl
    : previousArtifactOrigin;
  return {
    feedOrigin,
    artifactOrigin: artifactOrigin ?? previousArtifactOrigin,
  };
}

/** Renew the offer (or derive signed envelopes for an alternate release origin) without rebuilding, re-signing or replacing installed bytes. */
export async function renewReleaseMetadata({ directory, out, signing, lifetimeDays = 30, origin, artifactOrigin, edition: id = DEFAULT_DESKTOP_EDITION }, dependencies = {}) {
  const edition = desktopEdition(id);
  const source = resolve(directory), output = resolve(out), signer = dependencies.signer ?? createProductionSigner(signing);
  const verify = dependencies.verify ?? verifyReleaseEntry;
  const index = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8')), entries = indexEntries(index);
  if (indexEdition(index).id !== edition.id) throw new Error('Metadata renewal desktop edition mismatch');
  if (!entries.length) throw new Error('No signed releases to renew');
  const verified = [];
  for (const item of entries) verified.push(await verify({ ...item, edition: edition.id, read: name => readFile(join(source, name)), proof: name => fileProof(join(source, name)), localPath: name => join(source, name), requireFresh: false }));
  await signer.preflight();
  await mkdir(resolve(output, '..'), { recursive: true });
  await mkdir(output, { mode: 0o700 });
  let manifest;
  for (const { release, receipt, records } of verified) {
    const target = `${release.platform}-${release.arch}`, receiptFile = receiptName(release.channel, target, release.version, edition.id);
    const names = new Set([receiptFile, `${receiptFile}.sig`, receipt.artifacts.update.file, receipt.artifacts.download.file]);
    for (const name of names) await copyFile(join(source, name), join(output, name), constants.COPYFILE_EXCL);
    const origins = resolveRenewalOrigins({ release, edition, origin, artifactOrigin });
    const identity = releaseIdentity({ ...release, edition: edition.id, origin: origins.feedOrigin });
    const result = await createReleaseMetadata({ identity, directory: output, artifact: join(output, receipt.artifacts.update.file), download: join(output, receipt.artifacts.download.file), signer,
      artifactSignatures: { update: receipt.artifacts.update.signature, download: receipt.artifacts.download.signature }, artifactOrigin: origins.artifactOrigin, lifetimeDays });
    // Existing canonical signature attachments and receipt bytes must survive
    // unchanged, or immutable-file publication will reject the renewal.
    for (const name of new Set([...names, `${receipt.artifacts.update.file}.sig`, `${receipt.artifacts.download.file}.sig`])) {
      const previous = records.find(record => record.file === name), actual = await fileProof(join(output, name));
      if (!previous || previous.size !== actual.size || previous.sha256 !== actual.sha256) throw new Error('Metadata renewal changed an immutable release attachment');
    }
    manifest = mergeReleaseIndexes(result.manifest, manifest);
  }
  await writeImmutable(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { output, manifest, metadataRenewed: true, artifactsChanged: false, published: false };
}

/**
 * Renew a published remote release set's signed 30-day envelopes in place
 * without transferring or modifying any remote installer binaries or receipts.
 */
export async function renewRemoteRelease(
  {
    out,
    signing,
    lifetimeDays = 30,
    origin,
    artifactOrigin,
    edition: id = DEFAULT_DESKTOP_EDITION,
    ifPresent = false,
    skipRestart = false,
    skipVerifyHttp = false,
    publishedAt,
    onProgress,
  },
  dependencies = {},
) {
  const edition = desktopEdition(id);
  const remote = dependencies.remote;
  if (!remote) throw new Error('A release store is required');
  if (remote.edition !== undefined && remote.edition !== edition.id) {
    throw new Error('Release store edition mismatch');
  }
  const verify = dependencies.verify ?? verifyReleaseEntry;
  const originalBytes = await remote.read('manifest.json');
  if (!originalBytes?.length && ifPresent) {
    return {
      skipped: true,
      reason: 'remote_manifest_absent',
      metadataRenewed: false,
      artifactsChanged: false,
      published: false,
    };
  }
  const previous = parseRemoteIndex(originalBytes);
  if (!previous) throw new Error('No published Electron release index exists');
  if (indexEdition(previous).id !== edition.id) {
    throw new Error('Metadata renewal desktop edition mismatch');
  }
  const entries = indexEntries(previous);
  if (!entries.length) throw new Error('No signed releases to renew');
  const originalHash = bytesProof('manifest.json', originalBytes).sha256;

  const verified = [];
  for (const item of entries) {
    verified.push(await verify({
      ...item,
      edition: edition.id,
      read: name => remote.read(name),
      proof: name => remote.proof(name),
      localPath: () => undefined,
      requireFresh: false,
    }));
  }

  const signer = dependencies.signer ?? createProductionSigner(signing);
  await signer.preflight();

  const ownsOutput = !out;
  const output = out ? resolve(out) : await privateDirectory();
  if (out) {
    await mkdir(resolve(output, '..'), { recursive: true });
    await mkdir(output, { mode: 0o700 });
  }

  try {
    let manifest;
    const envelopeUploads = [];
    const renewedReleases = [];
    for (const { release, receipt } of verified) {
      const origins = resolveRenewalOrigins({ release, edition, origin, artifactOrigin });
      const identity = releaseIdentity({
        ...release,
        edition: edition.id,
        origin: origins.feedOrigin,
      });
      const result = await createReleaseMetadata({
        identity,
        directory: output,
        signer,
        artifactProofs: {
          update: receipt.artifacts.update,
          download: receipt.artifacts.download,
        },
        artifactSignatures: {
          update: receipt.artifacts.update.signature,
          download: receipt.artifacts.download.signature,
        },
        artifactOrigin: origins.artifactOrigin,
        ...(publishedAt ? { publishedAt } : {}),
        lifetimeDays,
      });
      manifest = mergeReleaseIndexes(result.manifest, manifest);
      const localEnvelopePath = join(output, result.entry.envelopeFile);
      const envelopeProof = await fileProof(localEnvelopePath);
      const envelope = JSON.parse(await readFile(localEnvelopePath, 'utf8'));
      envelopeUploads.push({ localPath: localEnvelopePath, proof: envelopeProof });
      renewedReleases.push({ release: result.release, receipt, envelope });
    }

    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const manifestRecord = bytesProof('manifest.json', manifestBytes);
    const manifestPath = join(output, 'manifest.json');
    await writeImmutable(manifestPath, manifestBytes);

    await remote.prepare();
    for (const { localPath, proof } of envelopeUploads) {
      const existing = await remote.proof(proof.file);
      if (existing && (existing.sha256 !== proof.sha256 || existing.size !== proof.size)) {
        throw new Error(`Refusing to replace published envelope ${proof.file} with different bytes`);
      }
      if (!existing) {
        const temporary = `.upload-${proof.file}-${proof.sha256}.tmp`;
        await remote.put(localPath, temporary);
        const uploaded = await remote.proof(temporary);
        if (uploaded?.sha256 !== proof.sha256 || uploaded?.size !== proof.size) {
          throw new Error('Uploaded envelope hash mismatch; manifest unchanged');
        }
        await remote.publishFile(temporary, proof.file, proof.sha256);
      }
    }
    for (const { proof } of envelopeUploads) {
      if ((await remote.proof(proof.file))?.sha256 !== proof.sha256) {
        throw new Error('Final envelope hash mismatch; manifest unchanged');
      }
    }

    const temporaryManifest = `.manifest-${manifestRecord.sha256}.tmp`;
    await remote.put(manifestPath, temporaryManifest);
    if ((await remote.proof(temporaryManifest))?.sha256 !== manifestRecord.sha256) {
      throw new Error('Manifest upload hash mismatch; manifest unchanged');
    }
    try {
      await remote.compareAndSwap(temporaryManifest, originalHash);
    } catch (error) {
      throw new Error(`Index renewal was not confirmed; inspect with --verify-only before retrying: ${error.message}`);
    }

    if (!skipRestart) {
      try {
        await remote.restart();
      } catch (error) {
        throw new Error(`Renewed release index is committed, but service restart failed; recover the service and run --verify-only: ${error.message}`);
      }
    }
    if (!skipVerifyHttp) {
      try {
        await remote.verifyHttp(renewedReleases);
      } catch (error) {
        throw new Error(`Renewed release index is committed, but public verification failed: ${error.message}`);
      }
    }
    onProgress?.(`Renewed ${envelopeUploads.length} signed release envelopes`);
    return {
      ...(out ? { output } : {}),
      manifest,
      platforms: indexEntries(manifest).map(({ channel, target, entry }) => ({ channel, target, version: entry.version })),
      metadataRenewed: true,
      artifactsChanged: false,
      published: true,
    };
  } finally {
    if (ownsOutput) {
      await rm(output, { recursive: true, force: true });
    }
  }
}
