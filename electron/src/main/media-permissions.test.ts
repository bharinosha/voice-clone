import { describe, expect, it, vi } from 'vitest';
import {
  allowsDisplayAudioCapture,
  allowsRendererPermission,
  installRendererPermissions,
} from './media-permissions';
import { SystemAudioGate } from './system-audio';

describe('renderer permissions', () => {
  it('grants trusted audio and denies camera or foreign origins', () => {
    expect(allowsRendererPermission('media', 'app://voiceclone/#/capture', ['audio'])).toBe(true);
    expect(allowsRendererPermission('media', 'app://voiceclone/#/capture', ['video'])).toBe(false);
    expect(allowsRendererPermission('media', 'https://example.com', ['audio'])).toBe(false);
    expect(
      allowsRendererPermission(
        'media',
        'app://voiceclone/frame.html',
        ['audio'],
        undefined,
        false,
      ),
    ).toBe(false);
    expect(
      allowsRendererPermission(
        'media',
        'http://localhost:3902/#/capture',
        ['audio'],
        'http://localhost:3902',
      ),
    ).toBe(true);
  });

  it('allows only the trusted browser permissions used by the renderer', () => {
    expect(
      allowsRendererPermission('clipboard-read', 'app://voiceclone/index.html', undefined),
    ).toBe(true);
    expect(allowsRendererPermission('fullscreen', 'app://voiceclone/index.html', undefined)).toBe(
      true,
    );
    expect(
      allowsRendererPermission('speaker-selection', 'app://voiceclone/index.html', undefined),
    ).toBe(true);
    expect(allowsRendererPermission('speaker-selection', 'https://example.com', undefined)).toBe(
      false,
    );
    expect(
      allowsRendererPermission('notifications', 'app://voiceclone/index.html', undefined),
    ).toBe(false);
  });

  it('denies a media request whose type it cannot classify as audio', () => {
    // The app only ever asks for the microphone, so "no type" and "unknown
    // type" are not evidence of an audio-only request: deny them instead of
    // granting whatever Chromium could not name.
    expect(allowsRendererPermission('media', 'app://voiceclone/#/capture', undefined)).toBe(false);
    expect(allowsRendererPermission('media', 'app://voiceclone/#/capture', [])).toBe(false);
    expect(allowsRendererPermission('media', 'app://voiceclone/#/capture', ['unknown'])).toBe(
      false,
    );
    expect(
      allowsRendererPermission('media', 'app://voiceclone/#/capture', ['audio', 'video']),
    ).toBe(false);
    // A named audio request still passes on both handers.
    expect(allowsRendererPermission('media', 'app://voiceclone/#/capture', ['audio'])).toBe(true);
  });

  it('installs matching check and request handlers', () => {
    let check: (...args: any[]) => boolean = () => false;
    let request: (...args: any[]) => void = () => {};
    const fakeSession = {
      setPermissionCheckHandler: vi.fn((handler) => {
        check = handler;
      }),
      setPermissionRequestHandler: vi.fn((handler) => {
        request = handler;
      }),
    };
    installRendererPermissions(fakeSession as never);

    expect(
      check(null, 'media', 'app://voiceclone', {
        isMainFrame: true,
        requestingUrl: 'app://voiceclone/#/capture',
        mediaType: 'audio',
      }),
    ).toBe(true);
    const callback = vi.fn();
    request({ getURL: () => 'app://voiceclone/#/capture' }, 'media', callback, {
      isMainFrame: true,
      requestingUrl: 'app://voiceclone/#/capture',
      mediaTypes: ['video'],
    });
    expect(callback).toHaveBeenCalledWith(false);
  });

  it('grants loopback display audio only to a trusted main frame requesting audio', () => {
    expect(allowsDisplayAudioCapture('app://voiceclone/#/capture', true)).toBe(true);
    expect(allowsDisplayAudioCapture('app://voiceclone/#/capture', false)).toBe(false);
    expect(allowsDisplayAudioCapture('https://example.com', true)).toBe(false);
    expect(allowsDisplayAudioCapture('app://voiceclone/frame.html', true, undefined, false)).toBe(
      false,
    );
    expect(
      allowsDisplayAudioCapture('http://localhost:3902/#/capture', true, 'http://localhost:3902'),
    ).toBe(true);
  });

  it('installs a display media handler that returns loopback audio for trusted requests', async () => {
    let displayHandler: (...args: any[]) => void = () => {};
    const fakeSession = {
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn((handler) => {
        displayHandler = handler;
      }),
    };
    const fakeSource = { id: 'screen:0:0', name: 'Entire Screen' };
    const getSources = vi.fn().mockResolvedValue([fakeSource]);
    const gate = new SystemAudioGate();
    installRendererPermissions(fakeSession as never, undefined, getSources as never, gate);
    const trusted = {
      audioRequested: true,
      securityOrigin: 'app://voiceclone',
      frame: { url: 'app://voiceclone/#/clone', parent: null },
    };

    // Display capture stays closed until the recorder arms it (#4707).
    const unarmedCallback = vi.fn();
    displayHandler(trusted, unarmedCallback);
    expect(unarmedCallback).toHaveBeenCalledWith({});
    expect(getSources).not.toHaveBeenCalled();

    gate.arm();
    const allowedCallback = vi.fn();
    displayHandler(
      {
        audioRequested: true,
        securityOrigin: 'app://voiceclone',
        frame: { url: 'app://voiceclone/#/clone', parent: null },
      },
      allowedCallback,
    );
    await vi.waitFor(() =>
      expect(allowedCallback).toHaveBeenCalledWith({ video: fakeSource, audio: 'loopback' }),
    );

    // One request per arm.
    const replayCallback = vi.fn();
    displayHandler(trusted, replayCallback);
    expect(replayCallback).toHaveBeenCalledWith({});

    gate.arm();

    const deniedCallback = vi.fn();
    displayHandler(
      {
        audioRequested: true,
        securityOrigin: 'https://evil.example',
        frame: { url: 'https://evil.example/', parent: null },
      },
      deniedCallback,
    );
    expect(deniedCallback).toHaveBeenCalledWith({});
    // A refused foreign request does not spend the arm, and a destroyed frame is refused.
    const detachedCallback = vi.fn();
    displayHandler({ ...trusted, frame: null }, detachedCallback);
    expect(detachedCallback).toHaveBeenCalledWith({});
    expect(gate.isArmed()).toBe(true);
  });

  it('lets an armed recording through display capture but never the camera (#4707)', () => {
    const url = 'app://voiceclone/#/clone';
    // Unarmed: a display-capture request (no device type) stays denied.
    expect(allowsRendererPermission('media', url, [])).toBe(false);
    expect(allowsRendererPermission('display-capture', url, undefined)).toBe(false);
    // Armed: the trusted main frame's display capture passes.
    expect(allowsRendererPermission('media', url, [], undefined, true, true)).toBe(true);
    expect(allowsRendererPermission('display-capture', url, undefined, undefined, true, true)).toBe(
      true,
    );
    // Arming never grants the camera, a foreign origin, a subframe or another permission.
    expect(allowsRendererPermission('media', url, ['video'], undefined, true, true)).toBe(false);
    expect(allowsRendererPermission('media', url, ['audio', 'video'], undefined, true, true)).toBe(
      false,
    );
    expect(
      allowsRendererPermission('media', 'https://example.com', [], undefined, true, true),
    ).toBe(false);
    expect(allowsRendererPermission('media', url, [], undefined, false, true)).toBe(false);
    expect(allowsRendererPermission('notifications', url, undefined, undefined, true, true)).toBe(
      false,
    );
  });

  it('consults the system-audio gate from both permission handlers', () => {
    let check: (...args: any[]) => boolean = () => false;
    let request: (...args: any[]) => void = () => {};
    const fakeSession = {
      setPermissionCheckHandler: vi.fn((handler) => {
        check = handler;
      }),
      setPermissionRequestHandler: vi.fn((handler) => {
        request = handler;
      }),
    };
    const gate = new SystemAudioGate();
    installRendererPermissions(fakeSession as never, undefined, undefined, gate);
    const url = 'app://voiceclone/#/clone';
    const details = { isMainFrame: true, requestingUrl: url, mediaTypes: [] };
    const callback = vi.fn();
    request({ getURL: () => url }, 'media', callback, details);
    expect(callback).toHaveBeenLastCalledWith(false);
    gate.arm();
    request({ getURL: () => url }, 'media', callback, details);
    expect(callback).toHaveBeenLastCalledWith(true);
    request({ getURL: () => url }, 'media', callback, { ...details, mediaTypes: ['video'] });
    expect(callback).toHaveBeenLastCalledWith(false);
    expect(
      check(null, 'display-capture', 'app://voiceclone', {
        isMainFrame: true,
        requestingUrl: url,
      }),
    ).toBe(true);
  });
});
