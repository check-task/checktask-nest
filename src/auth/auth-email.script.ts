import { KST_OFFSET_MS } from '../common/utils/date.util';

// 인증 메일 발송 한도 확인과 코드 저장을 원자적으로 처리한다.
export const RESERVE_SIGNUP_EMAIL = `
local dailyCountKey = KEYS[1]
local cooldownKey = KEYS[2]
local codeKey = KEYS[3]
local dailyLimit = tonumber(ARGV[1])
local ttlSeconds = ARGV[2]
local codeDigest = ARGV[3]

local storedCount = redis.call('GET', dailyCountKey)
local count = tonumber(storedCount or '0')
if count >= dailyLimit then
  return 'daily_limit'
end
if redis.call('EXISTS', cooldownKey) == 1 then
  return 'cooldown'
end

-- Redis 서버 시각 기준으로 한국 시간 다음 자정을 계산한다.
local now = tonumber(redis.call('TIME')[1])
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
  local removeCooldown = redis.pcall('DEL', cooldownKey)
  if (type(restoreCount) == 'table' and restoreCount.err)
    or (type(removeCooldown) == 'table' and removeCooldown.err) then
    return redis.error_reply('ERR signup email reservation rollback failed: ' .. errorMessage)
  end
  return redis.error_reply('ERR signup email reservation failed: ' .. errorMessage)
end

redis.call('INCR', dailyCountKey)
local expiry = redis.pcall('EXPIREAT', dailyCountKey, nextMidnight)
if type(expiry) == 'table' and expiry.err then
  return rollbackReservation(expiry.err)
end

local cooldown = redis.pcall('SET', cooldownKey, '1', 'EX', ttlSeconds)
if type(cooldown) == 'table' and cooldown.err then
  return rollbackReservation(cooldown.err)
end

local code = redis.pcall('SET', codeKey, codeDigest, 'EX', ttlSeconds)
if type(code) == 'table' and code.err then
  return rollbackReservation(code.err)
end

return 'reserved'
`;
