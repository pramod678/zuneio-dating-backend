import { env } from '../../config/env.js';

/** DEV ONLY: prints the OTP to the server console instead of sending SMS/email. */
export const consoleOtp = {
  // Tests read codes from here instead of the console.
  lastCodes: new Map(),

  async send({ channel, identifier, code }) {
    this.lastCodes.set(identifier, code);
    if (env.NODE_ENV === 'test') return;
    console.log(`\n[dev-otp] ${channel} ${identifier} → ${code}\n`);
  },
};
