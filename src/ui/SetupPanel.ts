import { DEFAULT_SETUP, limitWingPair, sameSetup, type CarSetup, type CarSetups } from '../physics/CarSetup';

interface SetupField {
  id: string;
  key: keyof CarSetup;
  /** Slider units per setup unit. */
  scale: number;
  format: (slider: number) => string;
}

const percent = (v: number) => `${v}%`;
const signedPercent = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}%`;
const millimetres = (v: number) => `${v} mm`;

const FIELDS: readonly SetupField[] = [
  { id: 'setup-front-wing', key: 'frontWing', scale: 100, format: signedPercent },
  { id: 'setup-rear-wing', key: 'rearWing', scale: 100, format: signedPercent },
  { id: 'setup-brake-bias', key: 'brakeBias', scale: 100, format: percent },
  { id: 'setup-tyre-grip', key: 'tyreGrip', scale: 100, format: percent },
  { id: 'setup-frh', key: 'frontRideHeightMm', scale: 1, format: millimetres },
  { id: 'setup-rrh', key: 'rearRideHeightMm', scale: 1, format: millimetres },
];

/**
 * Setup of every driver's car, always reachable in the settings. The panel owns the values (the
 * worker only receives them), so a snapshot on its way never moves a slider the user is dragging.
 */
export class SetupPanel {
  private readonly picker = document.getElementById('setup-driver') as HTMLSelectElement;
  private readonly reset = document.getElementById('setup-reset') as HTMLButtonElement;
  private followed: string | undefined;

  constructor(
    private readonly drivers: readonly { color: string; driverName: string }[],
    private readonly setups: CarSetups,
    private readonly onChange: (color: string, setup: CarSetup, setups: CarSetups) => void,
  ) {
    for (const driver of drivers) this.picker.add(new Option(driver.driverName, driver.color));
    this.picker.addEventListener('change', () => this.render());
    this.reset.addEventListener('click', () => this.store({ ...DEFAULT_SETUP }));
    for (const field of FIELDS) {
      const input = document.getElementById(field.id) as HTMLInputElement;
      input.addEventListener('input', () => this.edit(field, Number(input.value) / field.scale));
    }
    this.render();
  }

  /** Shows the car the user follows, once per selection: the picker stays free in between. */
  follow(color: string | undefined): void {
    if (color === this.followed) return;
    this.followed = color;
    this.pick(color);
  }

  /** Opens the settings section at the setup of this driver. */
  open(color: string | undefined): void {
    this.pick(color);
    const panel = document.getElementById('setup-panel');
    const section = panel?.closest('details');
    if (section) section.open = true;
    panel?.scrollIntoView({ block: 'nearest' });
    this.picker.focus({ preventScroll: true });
  }

  private pick(color: string | undefined): void {
    if (!this.drivers.some(d => d.color === color)) return;
    this.picker.value = color!;
    this.render();
  }

  private current(): CarSetup { return this.setups[this.picker.value] ?? { ...DEFAULT_SETUP }; }

  private edit(field: SetupField, value: number): void {
    const setup = { ...this.current(), [field.key]: value };
    // The front wing may not exceed the rear one (see `limitWingPair`): the other slider follows.
    if (field.key === 'frontWing') setup.rearWing = Math.max(setup.rearWing, value);
    this.store(limitWingPair(setup));
  }

  private store(setup: CarSetup): void {
    const color = this.picker.value;
    if (sameSetup(setup, DEFAULT_SETUP)) delete this.setups[color];
    else this.setups[color] = setup;
    this.onChange(color, setup, this.setups);
    this.render();
  }

  private render(): void {
    const setup = this.current();
    for (const { id, key, scale, format } of FIELDS) {
      const slider = Math.round(setup[key] * scale);
      (document.getElementById(id) as HTMLInputElement).value = String(slider);
      document.getElementById(`${id}-value`)!.textContent = format(slider);
    }
    this.reset.disabled = sameSetup(setup, DEFAULT_SETUP);
    for (const [i, driver] of this.drivers.entries()) {
      const text = driver.driverName + (this.setups[driver.color] ? ' · zmienione' : '');
      if (this.picker.options[i].text !== text) this.picker.options[i].text = text;
    }
  }
}
