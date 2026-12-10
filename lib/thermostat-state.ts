import type { Device, DeviceUpdateRequest, ThermostatProgram } from "./ebeco-types";

type Capability = "target_temperature" | "onoff" | "thermostat_program";
type Value = number | boolean | ThermostatProgram;
const ACK_TIMEOUT_MS = 120000;

/** Serializes polling and writes and protects accepted values from stale cloud reads. */
export class ThermostatState {
  private queue: Promise<void> = Promise.resolve();
  private polling: Promise<void> | null = null;
  private pending = new Map<Capability, { value: Value; until: number }>();

  constructor(
    private readonly id: number,
    private readonly send: (request: DeviceUpdateRequest) => Promise<boolean>,
    private readonly publish: (capability: Capability, value: Value) => Promise<void>,
    private readonly now: () => number = Date.now
  ) {}

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    // A failed operation must not poison the queue.
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  setTemperature(value: number): Promise<void> {
    return this.write("target_temperature", value, { temperatureSet: value });
  }

  setPower(value: boolean): Promise<void> {
    return this.write("onoff", value, { powerOn: value });
  }

  setProgram(value: ThermostatProgram): Promise<void> {
    if (value === "Hotel" || value === "Remote") {
      return Promise.reject(new Error(`Cannot set thermostat program: ${value}`));
    }
    return this.write("thermostat_program", value, { selectedProgram: value });
  }

  private write(
    capability: Capability,
    value: Value,
    changes: Omit<DeviceUpdateRequest, "id">
  ): Promise<void> {
    return this.enqueue(async () => {
      if (!(await this.send({ id: this.id, ...changes }))) {
        throw new Error("Ebeco rejected the thermostat update");
      }
      // Publish only after the API accepts the command. Acceptance is not
      // confirmation from the physical thermostat; polling reconciles later.
      this.pending.set(capability, { value, until: this.now() + ACK_TIMEOUT_MS });
      await this.publish(capability, value);
    });
  }

  private async reconcile(capability: Capability, value: Value): Promise<void> {
    const pending = this.pending.get(capability);
    if (pending && pending.value !== value && this.now() < pending.until) return;
    this.pending.delete(capability);
    await this.publish(capability, value);
  }

  /** Coalesce overlapping polling ticks rather than accumulating a backlog. */
  poll(read: () => Promise<Device>, telemetry: (data: Device) => Promise<void>): Promise<void> {
    if (this.polling) return this.polling;
    const operation = this.enqueue(async () => {
      const data = await read();
      await this.reconcile("target_temperature", data.temperatureSet);
      if (typeof data.powerOn === "boolean") await this.reconcile("onoff", data.powerOn);
      await this.reconcile("thermostat_program", data.selectedProgram || "Manual");
      await telemetry(data);
    });
    this.polling = operation.finally(() => { this.polling = null; });
    return this.polling;
  }
}
