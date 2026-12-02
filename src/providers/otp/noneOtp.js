import { AppError } from '../../common/errors.js';

/** OTP_PROVIDER=none: code sign-in is off. Nothing is sent or logged; every request is refused. */
export const noneOtp = {
  async send() {
    throw new AppError(503, 'AUTH_OTP_UNAVAILABLE', 'Sign-in codes aren’t available right now. Try another way to sign in.');
  },
};
