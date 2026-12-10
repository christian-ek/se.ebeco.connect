"use strict";

import Homey from "homey";
import { EbecoApi } from "../../lib/api";
import { ThermostatState } from "../../lib/thermostat-state";
import type {
  Device,
  ThermostatProgram,
  TemperatureRegulator,
} from "../../lib/ebeco-types";
import type {
  DeviceData,
  DeviceSettings as ThermostatSettings,
} from "../../lib/driver-types";

class ThermostatDevice extends Homey.Device {
  declare homey: any;
  private stateUpdates!: ThermostatState;
  private device!: DeviceData;
  private api!: EbecoApi;
  private interval!: NodeJS.Timeout;

  async onInit(): Promise<void> {
    this.device = this.getData();
    this.log("device loaded");
    this.printInfo();

    this.api = new EbecoApi(
      this.getSetting("username"),
      this.getSetting("password"),
      this.homey
    );

    this.stateUpdates = new ThermostatState(
      this.device.id,
      (request) => this.api.updateDeviceState(request),
      async (capability, value) => { await this.setCapabilityValue(capability, value); }
    );

    let updateInterval = Number(this.getSetting("interval")) * 1000;

    if (!updateInterval || updateInterval < 10000) {
      /* We never want to end up in a state where updateInterval is below 10000 */
      updateInterval = 10000;
    }

    this.log(
      `[${this.getName()}][${this.device.id}]`,
      `Update Interval: ${updateInterval}`
    );

    // New capability, can be removed once all installations are updated.
    if (!this.hasCapability("meter_power")) {
      try {
        await this.addCapability("meter_power");
        this.log("meter_power capability added successfully");
      } catch (error) {
        this.error("Error adding meter_power capability:", error);
      }
    }
    // End of removable code.

    this.registerCapabilityListener(
      "target_temperature",
      this.onCapabilitySetTemperature.bind(this)
    );
    this.registerCapabilityListener(
      "onoff",
      this.onCapabilitySetOnOff.bind(this)
    );
    this.registerCapabilityListener(
      "thermostat_program",
      this.onCapabilitySetThermostatProgram.bind(this)
    );

    await this.getDeviceData();

    this.interval = setInterval(async () => {
      await this.getDeviceData();
    }, updateInterval);
  }

  async getDeviceData(): Promise<void> {
    const { device } = this;

    try {
      await this.stateUpdates.poll(
        () => this.api.getDevice(device.id),
        async (data: Device) => {
          this.log(data);

          if (this.getSetting("regulator") === "temperatureFloor") {
            await this.setCapabilityValue(
              "measure_temperature",
              data.temperatureFloor
            );
            await this.setCapabilityValue(
              "measure_temperature.alt",
              data.temperatureRoom
            );
          } else if (this.getSetting("regulator") === "temperatureRoom") {
            await this.setCapabilityValue(
              "measure_temperature",
              data.temperatureRoom
            );
            await this.setCapabilityValue(
              "measure_temperature.alt",
              data.temperatureFloor
            );
          }

          if (data.relayOn) {
            await this.setCapabilityValue("measure_power", data.installedEffect);
          } else {
            await this.setCapabilityValue("measure_power", 0.5);
          }

          // Calculate and update cumulative energy consumption
          await this.updateCumulativeEnergy(
            data.todaysOnMinutes,
            data.installedEffect
          );

        }
      );
    } catch (err) {
      this.error(err);
    }
  }

  private async updateCumulativeEnergy(
    todaysOnMinutes: number,
    installedEffect: number
  ): Promise<void> {
    try {
      // Get stored values
      let cumulativeEnergy = this.getStoreValue("cumulative_energy_kwh") || 0;
      let lastTodaysMinutes = this.getStoreValue("last_todays_minutes") || 0;
      let lastDate =
        this.getStoreValue("last_date") || new Date().toDateString();

      const currentDate = new Date().toDateString();
      const todaysEnergyKwh = (todaysOnMinutes * installedEffect) / (1000 * 60);

      // Check if it's a new day (todaysOnMinutes reset)
      if (currentDate !== lastDate || todaysOnMinutes < lastTodaysMinutes) {
        // New day detected - add yesterday's final consumption to cumulative total
        const yesterdaysFinalEnergyKwh =
          (lastTodaysMinutes * installedEffect) / (1000 * 60);
        cumulativeEnergy += yesterdaysFinalEnergyKwh;

        this.log(
          `New day detected. Added ${yesterdaysFinalEnergyKwh.toFixed(
            3
          )} kWh to cumulative total. New cumulative: ${cumulativeEnergy.toFixed(
            3
          )} kWh`
        );

        // Update stored values for new day
        await this.setStoreValue("cumulative_energy_kwh", cumulativeEnergy);
        await this.setStoreValue("last_date", currentDate);
      }

      // Calculate total cumulative energy (historical + today's)
      const totalCumulativeEnergyKwh = cumulativeEnergy + todaysEnergyKwh;

      // Update meter_power with cumulative value (never decreases)
      await this.setCapabilityValue("meter_power", totalCumulativeEnergyKwh);

      // Store current values for next update
      await this.setStoreValue("last_todays_minutes", todaysOnMinutes);

      this.log(
        `Energy: Today: ${todaysEnergyKwh.toFixed(
          3
        )} kWh, Cumulative: ${totalCumulativeEnergyKwh.toFixed(3)} kWh`
      );
    } catch (err) {
      this.error("Error updating cumulative energy:", err);
    }
  }

  async setTempCapabilitiesOptions(
    regulator: TemperatureRegulator
  ): Promise<void> {
    this.log(
      "Updating measure_temperature and measure_temperature.alt capabilitiesOptions"
    );

    const floorOptions = {
      decimals: 0,
      title: {
        en: "Floor temperature",
        sv: "Golvtemperatur",
      },
    };

    const roomOptions = {
      decimals: 0,
      title: {
        en: "Room temperature",
        sv: "Rumstemperatur",
      },
    };

    if (regulator === "temperatureFloor") {
      this.setCapabilityOptions("measure_temperature", floorOptions);
      this.setCapabilityOptions("measure_temperature.alt", roomOptions);
    } else if (regulator === "temperatureRoom") {
      this.setCapabilityOptions("measure_temperature", roomOptions);
      this.setCapabilityOptions("measure_temperature.alt", floorOptions);
    }
  }

  async onCapabilitySetTemperature(value: number): Promise<void> {
    await this.stateUpdates.setTemperature(value);
  }

  async onCapabilitySetThermostatProgram(value: ThermostatProgram): Promise<void> {
    await this.stateUpdates.setProgram(value);
  }

  async onCapabilitySetOnOff(value: boolean): Promise<void> {
    await this.stateUpdates.setPower(value);
  }

  printInfo(): void {
    this.log("name:", this.getName());
    this.log("class:", this.getClass());
    this.log("data", this.getData());
    this.log("settings", {
      username: this.getSetting("username"),
      interval: this.getSetting("interval"),
      regulator: this.getSetting("regulator"),
    });
  }

  onAdded(): void {
    this.log("device added");
    this.printInfo();
    this.setTempCapabilitiesOptions(this.getSetting("regulator"));
  }

  onRenamed(name: string): void {
    this.log(`${name} renamed`);
  }

  setUpdateInterval(newInterval: number): void {
    let updateInterval = Number(newInterval) * 1000;
    if (!updateInterval || updateInterval < 10000) {
      /* We never want to end up in a state where updateInterval is below 10000 */
      updateInterval = 10000;
    }
    this.log(`Creating update interval with ${updateInterval}`);
    this.interval = setInterval(async () => {
      await this.getDeviceData();
    }, updateInterval);
  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param event the onSettings event data
   * @param event.oldSettings The old settings object
   * @param event.newSettings The new settings object
   * @param event.changedKeys An array of keys changed since the previous version
   * @returns return a custom message that will be displayed
   */
  async onSettings({
    oldSettings,
    newSettings,
    changedKeys,
  }: {
    oldSettings: ThermostatSettings;
    newSettings: ThermostatSettings;
    changedKeys: string[];
  }): Promise<string | void> {
    const { interval } = this;
    for (const name of changedKeys) {
      /* Log setting changes except for password */
      if (name !== "password") {
        this.log(
          `Setting '${name}' set '${oldSettings[name]}' => '${newSettings[name]}'`
        );
      }
      if (name === "regulator") {
        await this.setTempCapabilitiesOptions(newSettings[name]);
      }
    }
    if (oldSettings.interval !== newSettings.interval) {
      this.log(
        `Delete old interval of ${oldSettings.interval}s and creating new ${newSettings.interval}s`
      );
      clearInterval(interval);
      this.setUpdateInterval(newSettings.interval);
    }
  }

  onDeleted(): void {
    const { interval, device } = this;
    this.log(`${device.name} deleted`);
    clearInterval(interval);
  }
}

export = ThermostatDevice;
