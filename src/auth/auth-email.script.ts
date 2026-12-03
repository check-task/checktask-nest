import { KST_OFFSET_MS } from '../common/utils/date.util';

// 인증 메일 발송 한도 확인과 코드 저장을 원자적으로 처리한다.
export const RESERVE_EMAIL_CODE = `
local dailyCountKey = KEYS[1]
local cooldownKey = KEYS[2]
local codeKey = KEYS[3]
local reservationKey = KEYS[4]
local dailyLimit = tonumber(ARGV[1])
local validitySeconds = tonumber(ARGV[2])
local codeDigest = ARGV[3]
local retentionSeconds = ARGV[4]

local storedCount = redis.call('GET', dailyCountKey)
local count = tonumber(storedCount or '0')
if count >= dailyLimit then
  return 'daily_limit'
end
if redis.call('EXISTS', cooldownKey) == 1 then
  return 'cooldown'
end

-- Redis 서버 시각 기준으로 한국 시간 다음 자정을 계산한다.
local time = redis.call('TIME')
local now = tonumber(time[1])
local nowMs = now * 1000 + math.floor(tonumber(time[2]) / 1000)
local kstOffset = ${KST_OFFSET_MS / 1000}
local daySeconds = 86400
local nextMidnight = (math.floor((now + kstOffset) / daySeconds) + 1)
  * daySeconds - kstOffset

local function rollbackReservation(errorMessage)
  local restoreCount
  if storedCount then
    restoreCount = redis.pcall('DECR', dailyCountKey)
  else
    restoreCount = redis.pcall('DEL', dailyCountKey)
  end
  local removeCooldown = redis.pcall('DEL', cooldownKey, reservationKey)
  if (type(restoreCount) == 'table' and restoreCount.err)
    or (type(removeCooldown) == 'table' and removeCooldown.err) then
    return redis.error_reply('ERR email code reservation rollback failed: ' .. errorMessage)
  end
  return redis.error_reply('ERR email code reservation failed: ' .. errorMessage)
end

redis.call('INCR', dailyCountKey)
local expiry = redis.pcall('EXPIREAT', dailyCountKey, nextMidnight)
if type(expiry) == 'table' and expiry.err then
  return rollbackReservation(expiry.err)
end

local cooldown = redis.pcall('SET', cooldownKey, '1', 'EX', validitySeconds)
if type(cooldown) == 'table' and cooldown.err then
  return rollbackReservation(cooldown.err)
end

local reservation = redis.pcall('SET', reservationKey, '1', 'EXAT', nextMidnight)
if type(reservation) == 'table' and reservation.err then
  return rollbackReservation(reservation.err)
end

local validUntilMs = nowMs + validitySeconds * 1000
local storedCode = validUntilMs .. ':0:' .. codeDigest
local code = redis.pcall('SET', codeKey, storedCode, 'EX', retentionSeconds)
if type(code) == 'table' and code.err then
  return rollbackReservation(code.err)
end

return 'reserved'
`;

export const REFUND_EMAIL_CODE = `
local dailyCountKey = KEYS[1]
local reservationKey = KEYS[2]

local count = tonumber(redis.call('GET', dailyCountKey) or '0')
if count > 0 and redis.call('DEL', reservationKey) == 1 then
  redis.call('DECR', dailyCountKey)
end
`;

export const VERIFY_EMAIL_CODE = `
local codeKey = KEYS[1]
local verifiedKey = KEYS[2]
local submittedDigest = ARGV[1]
local maxFailures = tonumber(ARGV[2])
local verifiedTtlSeconds = ARGV[3]

local storedCode = redis.call('GET', codeKey)
local remainingMs = redis.call('PTTL', codeKey)
if not storedCode or remainingMs <= 0 then
  return 'expired'
end

local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local validUntil, failures, expectedDigest = string.match(storedCode, '^(%d+):(%d+):(.+)$')
local validUntilMs = tonumber(validUntil) or nowMs + remainingMs
if nowMs >= validUntilMs then
  return 'expired'
end

failures = tonumber(failures) or 0
expectedDigest = expectedDigest or storedCode

if submittedDigest == expectedDigest then
  if verifiedKey then
    redis.call('SET', verifiedKey, '1', 'EX', verifiedTtlSeconds)
  end
  redis.call('DEL', codeKey)
  return 'verified'
end

failures = failures + 1
if failures >= maxFailures then
  redis.call('DEL', codeKey)
  return 'attempts_exhausted'
end

local updatedCode = validUntilMs .. ':' .. failures .. ':' .. expectedDigest
redis.call('SET', codeKey, updatedCode, 'PX', remainingMs)
return 'invalid'
`;
