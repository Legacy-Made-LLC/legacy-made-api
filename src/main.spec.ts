import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';

jest.mock('./instrument', () => ({}));
jest.mock('./app.module', () => ({ AppModule: class {} }));
jest.mock('@nestjs/core', () => ({ NestFactory: { create: jest.fn() } }));
jest.mock('@sentry/nestjs', () => ({ flush: jest.fn() }));

describe('main', () => {
  const app = {
    get: () => ({ get: () => [''] }),
    enableCors: jest.fn(),
    listen: jest.fn(),
  };
  const flush = Sentry.flush as jest.Mock;
  let exit: jest.SpyInstance;
  let fatal: jest.SpyInstance;
  let unhandled: jest.Mock;

  /** Run `main.ts` from scratch and let its promises settle. */
  async function start() {
    jest.isolateModules(() => {
      // Each isolated run re-creates the mocks above; share this file's copies.
      jest.doMock('@nestjs/common', () => ({ Logger }));
      jest.doMock('@nestjs/core', () => ({ NestFactory }));
      jest.doMock('@sentry/nestjs', () => Sentry);
      jest.doMock('./config/api-config.service', () => ({}));
      jest.doMock('./lib/sentry-logger', () => ({ SentryLogger: class {} }));
      jest.requireActual('./main');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  beforeEach(() => {
    (NestFactory.create as jest.Mock).mockResolvedValue(app);
    app.listen.mockResolvedValue(undefined);
    flush.mockResolvedValue(true);
    exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
    fatal = jest.spyOn(Logger.prototype, 'fatal').mockReturnValue(undefined);
    unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('keeps running when startup succeeds', async () => {
    await start();

    expect(app.listen).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('reports the error, then exits with code 1, when startup fails', async () => {
    const error = new Error('database unavailable');
    app.listen.mockRejectedValue(error);

    await start();

    expect(fatal).toHaveBeenCalledWith('Startup failed', error);
    expect(exit).toHaveBeenCalledWith(1);
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(
      exit.mock.invocationCallOrder[0],
    );
    expect(unhandled).not.toHaveBeenCalled();
  });
});
