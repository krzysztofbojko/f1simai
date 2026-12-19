import type { SilenceReason, SoundSource } from '../audio/SoundScene';
import { icon } from './icons';

const REASONS: Record<SilenceReason, string> = {
  muted: 'Dźwięk wyciszony. Kliknij, aby włączyć',
  hidden: 'Wycisz dźwięk',
  paused: 'Cisza: symulacja stoi',
  finished: 'Cisza: sesja zakończona',
  tempo: 'Cisza: dźwięk działa tylko przy tempie 1× i 2×',
  profile: 'Cisza: wybrany profil mocy obliczeniowej przyspiesza symulację. Dźwięk działa przy profilach Eco i Balanced',
  'no-car': 'Cisza: kliknij bolid lub kierowcę, aby go usłyszeć',
  'car-out': 'Cisza: wybrany bolid odpadł',
};

function read(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } }
function save(key: string, value: string): void { try { localStorage.setItem(key, value); } catch { /* lasts until reload */ } }

const DEFAULT_VOLUME = 70;

/** The remembered volume (percent); anything that is not a number, an empty text too, gives the default. */
export function storedVolume(saved: string | null): number {
  const level = saved?.trim() ? Number(saved) : NaN;
  return Number.isFinite(level) ? Math.max(0, Math.min(100, level)) : DEFAULT_VOLUME;
}

interface SoundControlsHost {
  onVolume(volume: number): void;
  removeMicrophone(): void;
}

/** Mute button, volume slider and the choice between the car and the microphone; remembered across reloads. */
export class SoundControls {
  private isMuted = read('f1_sound_muted') === '1';
  private level = storedVolume(read('f1_sound_volume'));
  private wantedSource: SoundSource = read('f1_sound_source') === 'microphone' ? 'microphone' : 'car';
  private shown = '';
  private readonly muteButton = document.getElementById('btn-sound')!;
  private readonly row = document.getElementById('microphone-row')!;
  private readonly sourceButtons = [...document.querySelectorAll<HTMLElement>('[data-listen]')];

  constructor(host: SoundControlsHost) {
    const slider = document.getElementById('slider-sound-volume') as HTMLInputElement;
    slider.value = String(this.level);
    slider.addEventListener('input', () => {
      this.level = Number(slider.value);
      save('f1_sound_volume', slider.value);
      host.onVolume(this.volume);
      if (this.isMuted) this.setMuted(false);
    });
    // Left focused, the slider would also take the arrow keys that steer the player's car.
    slider.addEventListener('pointerup', () => slider.blur());
    this.muteButton.addEventListener('click', () => this.setMuted(!this.isMuted));
    window.addEventListener('keydown', e => {
      if (e.key.toLowerCase() !== 'm' || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if ((e.target as HTMLElement | null)?.closest?.('input:not([type="range"]), select, textarea, [contenteditable]')) return;
      this.setMuted(!this.isMuted);
    });
    for (const button of this.sourceButtons) button.addEventListener('click', () => this.setSource(button.dataset.listen as SoundSource));
    document.getElementById('btn-microphone-remove')!.addEventListener('click', () => host.removeMicrophone());
  }

  get muted(): boolean { return this.isMuted; }
  get volume(): number { return this.level / 100; }

  /** The microphone can be listened to only while there is one. */
  source(hasMicrophone: boolean): SoundSource { return hasMicrophone ? this.wantedSource : 'car'; }

  setSource(source: SoundSource): void { this.wantedSource = source; save('f1_sound_source', source); }

  private setMuted(muted: boolean): void { this.isMuted = muted; save('f1_sound_muted', muted ? '1' : '0'); }

  /** Cheap to call often: it touches the page only when something changed. */
  show(silence: SilenceReason | null, hasMicrophone: boolean): void {
    const source = this.source(hasMicrophone), key = `${this.isMuted}|${silence}|${hasMicrophone}|${source}`;
    if (key === this.shown) return;
    this.shown = key;
    this.muteButton.innerHTML = icon(this.isMuted ? 'speakerMuted' : 'speaker');
    this.muteButton.setAttribute('aria-pressed', String(this.isMuted));
    this.muteButton.classList.toggle('is-silent', silence !== null);
    this.muteButton.title = `${silence ? REASONS[silence] : 'Wycisz dźwięk'} (M)`;
    this.row.classList.toggle('hidden', !hasMicrophone);
    for (const button of this.sourceButtons) button.setAttribute('aria-pressed', String(button.dataset.listen === source));
  }
}
