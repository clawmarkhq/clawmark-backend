# Verify a Clawmark webhook in Ruby. Standard library only.
require "openssl"

# Constant-time string comparison that works on any Ruby version.
def secure_compare(a, b)
  return false unless a.bytesize == b.bytesize

  left = a.unpack("C*")
  result = 0
  b.each_byte { |byte| result |= byte ^ left.shift }
  result.zero?
end

# `raw_body` must be the exact bytes received, before any JSON parsing.
def verify(secret, raw_body, header, tolerance_secs = 300)
  pairs = header.split(",").map { |p| p.split("=", 2) }
  t = pairs.find { |k, _| k == "t" }&.last.to_i
  return false if t.zero? || (Time.now.to_i - t).abs > tolerance_secs

  expected = OpenSSL::HMAC.hexdigest("SHA256", secret, "#{t}.#{raw_body}")
  # During a secret rotation the header has two v1 values; accept either.
  pairs.select { |k, _| k == "v1" }.any? { |_, v| secure_compare(v.to_s, expected) }
end
