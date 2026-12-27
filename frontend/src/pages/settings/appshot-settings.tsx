import { useEffect, useRef, useState } from 'react';
import type { PetAppshotSettings, PetAppshotState } from '../../../../contracts/desktop-pet-appshot';
import type { DesktopPetApi } from '../../../bridge/pet-api';
import { DropdownSelect } from '../../components/DropdownSelect';
import { petMessages } from '../../pets/messages';
import { captureShortcut, shortcutLabel } from '../../pets/settings-model';
import { logHostDiagnostic } from './settings-error-text';

export function AppshotSettings({ api, language }: { api: DesktopPetApi; language: 'en' | 'zh' }) {
  const [state, setState] = useState<PetAppshotState | null>(null), [loaded, setLoaded] = useState(false), [error, setError] = useState(''), [pending, setPending] = useState(false);
  const m = petMessages(language);
  const [capturing, setCapturing] = useState(false), captureActive = useRef(false), captureButton = useRef<HTMLButtonElement>(null);
  const endCapture = () => { if (captureActive.current) { captureActive.current = false; void window.klaus.settings.keymap.captureEnd().catch(() => {}); } setCapturing(false); };
  useEffect(() => () => { if (captureActive.current) void window.klaus.settings.keymap.captureEnd().catch(() => {}); }, []);
  useEffect(() => {
    let current = true;
    setLoaded(false); setError('');
    api.appshotSettings().then(value => {
      if (current) { if (value?.unavailableReason) logHostDiagnostic('appshot', value.unavailableReason); setState(value); }
    }).catch(error => {
      if (current) { logHostDiagnostic('appshot', error); setError(m.appshotError); }
    }).finally(() => { if (current) setLoaded(true); });
    return () => { current = false; };
  }, [api, m]);
  const update = async (patch: Partial<PetAppshotSettings>) => {
    if (pending) return; setPending(true); setError('');
    try { setState(await api.updateAppshotSettings(patch)); } catch (error) { logHostDiagnostic('appshot', error); setError(m.appshotError); } finally { setPending(false); }
  };
  return <section className="pet-settings-section" aria-label={m.appshotTitle}>
    <div className="pet-settings-row"><div><strong>{m.appshotTitle}</strong><p>{m.appshotDescription}</p></div></div>
    {error && <p role="alert">{error}</p>}
    {!loaded ? <p role="status">{m.appshotLoading}</p> : !state ? null : <>
      {!state.supported && <p role="status">{m.appshotError}</p>}
      <fieldset disabled={pending || !state.supported} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="pet-settings-row"><label id="appshot-shortcut-label" htmlFor="appshot-shortcut">{m.appshotShortcut}</label><DropdownSelect triggerId="appshot-shortcut" ariaLabelledBy="appshot-shortcut-label" disabled={pending || !state.supported} value={state.settings.shortcut && !['DoubleCommand', 'DoubleAlt'].includes(state.settings.shortcut) ? 'custom' : state.settings.shortcut ?? ''} items={[
          { value: 'DoubleCommand', label: m.appshotDoubleCommand },
          { value: 'DoubleAlt', label: m.appshotDoubleAlt },
          ...(state.settings.shortcut && !['DoubleCommand', 'DoubleAlt'].includes(state.settings.shortcut)
            ? [{ value: 'custom', label: shortcutLabel(state.settings.shortcut, navigator.platform.includes('Mac')) }]
            : []),
          { value: '', label: m.appshotNoShortcut },
        ]} onChange={next => { if (next !== 'custom') void update({ shortcut: next || null }); }} /><button type="button" ref={captureButton} onClick={() => { void window.klaus.settings.keymap.captureBegin().then(() => { captureActive.current = true; setCapturing(true); captureButton.current?.focus(); }).catch((error: unknown) => { logHostDiagnostic('appshot', error); setError(m.appshotError); }); }} onBlur={endCapture} onKeyDown={event => {
          if (!capturing) return; event.preventDefault(); event.stopPropagation(); if (event.key === 'Escape') { endCapture(); return; } const shortcut = captureShortcut(event); if (shortcut !== null) { endCapture(); void update({ shortcut: shortcut || null }); }
        }}>{capturing ? m.appshotShortcutRecording : m.appshotCustomShortcut}</button></div>
        <div className="pet-settings-row"><label id="appshot-destination-label" htmlFor="appshot-destination">{m.appshotDestination}</label><DropdownSelect triggerId="appshot-destination" ariaLabelledBy="appshot-destination-label" disabled={pending || !state.supported} value={state.settings.destination} items={[
          { value: 'automatic', label: m.appshotAutomatic },
          { value: 'last-chat', label: m.appshotLastChat },
          { value: 'new-chat', label: m.appshotNewChat },
        ]} onChange={next => void update({ destination: next as PetAppshotSettings['destination'] })} /></div>
        <label className="pet-settings-toggle"><input type="checkbox" checked={state.settings.alwaysSendToMini} onChange={event => void update({ alwaysSendToMini: event.target.checked })} />{m.appshotPreferMini}</label>
        <label className="pet-settings-toggle"><input type="checkbox" checked={state.settings.soundEnabled} onChange={event => void update({ soundEnabled: event.target.checked })} />{m.appshotSound}</label>
      </fieldset>
    </>}
  </section>;
}
