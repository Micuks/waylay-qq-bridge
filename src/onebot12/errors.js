"use strict";

/** OneBot 12 返回码 + 动作级错误类型（供 actions / adapter 共用）。 */

const RTC = {
  OK: 0,
  BAD_REQUEST: 10001,
  UNSUPPORTED_ACTION: 10002,
  BAD_PARAM: 10003,
  UNSUPPORTED_PARAM: 10004,
  UNSUPPORTED_SEGMENT: 10005,
  BAD_SEGMENT_DATA: 10006,
  UNSUPPORTED_SEGMENT_DATA: 10007,
  UNKNOWN_SELF: 10102,
  INTERNAL: 20002,
  PLATFORM: 34000,
  PLATFORM_UNAVAILABLE: 34001,
  LOGIC: 35000,
};

class ApiError extends Error {
  constructor(retcode, message) {
    super(message);
    this.name = "ApiError";
    this.retcode = retcode;
  }
}

module.exports = { RTC, ApiError };
