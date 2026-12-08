import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import bencode from 'bencode';
import fastify, {LogController} from 'fastify';
import supertest from 'supertest';
import {beforeAll, describe, expect, it} from 'vitest';

import {buildPaths as paths} from '../../../shared/config/buildPaths';
import type {AddTorrentByFileOptions} from '../../../shared/schema/api/torrents';
import type {TorrentList} from '../../../shared/types/Torrent';
import {getTempPath} from '../../models/TemporaryStorage';
import constructRoutes from '../../routes';
import {getAuthToken} from '../../util/authUtil';

const app = fastify({
  bodyLimit: 100 * 1024 * 1024 * 1024,
  logController: new LogController({disableRequestLogging: true}),
  forceCloseConnections: true,
});
let request: supertest.Agent;

const authToken = `jwt=${getAuthToken('_config')}`;

beforeAll(async () => {
  await constructRoutes(app);
  await app.ready();
  request = supertest(app.server);
});

const singleTorrent = fs.readFileSync(path.join(paths.appSrc, 'fixtures/single.torrent'));

new MockAdapter(axios, {onNoMatch: 'passthrough'})
  .onGet('https://www.torrents/single.torrent')
  .reply(200, singleTorrent);

const addOptions: AddTorrentByFileOptions = {
  files: [singleTorrent.toString('base64')],
  destination: getTempPath('download'),
  isBasePath: false,
  start: false,
};

const makeTorrent = (name: string, pieceCount: number) => {
  const info = {name, 'piece length': 16384, length: pieceCount * 16384, pieces: crypto.randomBytes(pieceCount * 20)};
  return {
    file: Buffer.from(bencode.encode({announce: 'http://tracker.invalid/announce', info})).toString('base64'),
    hash: crypto.createHash('sha1').update(bencode.encode(info)).digest('hex').toUpperCase(),
  };
};

const listTorrents = async (): Promise<TorrentList> =>
  (await request.get('/api/torrents').set('Cookie', [authToken]).set('Accept', 'application/json').expect(200)).body
    .torrents;

const deleteTorrents = (hashes: string[]) =>
  request
    .post('/api/torrents/delete')
    .send({hashes, deleteData: false})
    .set('Cookie', [authToken])
    .set('Accept', 'application/json')
    .expect(200);

describe('POST /api/torrents/add-files', () => {
  it('Reports torrents rTorrent already has', async () => {
    const added = await request
      .post('/api/torrents/add-files')
      .send({...addOptions, tags: ['testAddExisting']})
      .set('Cookie', [authToken])
      .set('Accept', 'application/json');
    expect([200, 202]).toContain(added.status);

    // One it has, one it has not: the new one is added all the same.
    const fresh = makeTorrent('new', 1);
    const res = await request
      .post('/api/torrents/add-files')
      .send({...addOptions, files: [...addOptions.files, fresh.file], tags: ['testAddExisting']})
      .set('Cookie', [authToken])
      .set('Accept', 'application/json')
      .expect(409)
      .expect('Content-Type', /json/);
    expect(res.body).toMatchObject({code: 'EEXIST', count: 1});

    const viaURL = await request
      .post('/api/torrents/add-urls')
      .send({...addOptions, files: undefined, urls: ['https://www.torrents/single.torrent']})
      .set('Cookie', [authToken])
      .set('Accept', 'application/json')
      .expect(409);
    expect(viaURL.body).toMatchObject({code: 'EEXIST', count: 1});

    const torrents = await listTorrents();
    expect(torrents[fresh.hash]?.tags).toEqual(['testAddExisting']);

    await deleteTorrents(Object.keys(torrents));
  });

  it('Adds a torrent too large for one rTorrent request', async () => {
    // 1.8 MB of piece hashes: over 2 MiB in base64, more than rTorrent
    // 0.9.8 reads in one SCGI request.
    const large = makeTorrent('large', 90000);

    const res = await request
      .post('/api/torrents/add-files')
      .send({...addOptions, files: [large.file], tags: ['testAddLarge']})
      .set('Cookie', [authToken])
      .set('Accept', 'application/json')
      .expect('Content-Type', /json/);
    expect([200, 202]).toContain(res.status);

    expect((await listTorrents())[large.hash]?.tags).toEqual(['testAddLarge']);
    expect(fs.readdirSync(getTempPath('')).filter((file) => file.endsWith('.torrent'))).toEqual([]);

    await deleteTorrents([large.hash]);
  });
});
