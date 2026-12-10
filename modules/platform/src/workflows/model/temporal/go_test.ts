import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { argoDuration, atoi, parseGoDuration, parseGoFloat, positiveDuration, SECOND } from './go.ts'

/** The Go readers: where JavaScript's own would change a verdict. */

Deno.test('atoi is strconv.Atoi, not parseInt', () => {
  assertEquals(atoi('5'), 5)
  assertEquals(atoi('-5'), -5)
  assertEquals(atoi('+5'), 5)
  assertEquals(atoi('5m'), undefined)
  assertEquals(atoi(' 5'), undefined)
  assertEquals(atoi(''), undefined)
  assertEquals(atoi('1.0'), undefined)
})

Deno.test('parseGoFloat is strconv.ParseFloat, not parseFloat', () => {
  assertEquals(parseGoFloat('1.5'), 1.5)
  assertEquals(parseGoFloat('1e1'), 10)
  assertEquals(parseGoFloat('.5'), 0.5)
  assertEquals(parseGoFloat('1x'), undefined)
  assertEquals(parseGoFloat(''), undefined)
  assertEquals(parseGoFloat('Inf'), Infinity)
})

Deno.test('parseGoDuration is time.ParseDuration', () => {
  assertEquals(parseGoDuration('1h30m'), { ns: 5400 * SECOND })
  assertEquals(parseGoDuration('1.5h'), { ns: 5400 * SECOND })
  assertEquals(parseGoDuration('300ms'), { ns: 0.3 * SECOND })
  assertEquals(parseGoDuration('-1s'), { ns: -SECOND })
  assertEquals(parseGoDuration('0'), { ns: 0 })
  assertEquals(parseGoDuration('.5s'), { ns: 0.5 * SECOND })
  assertEquals(parseGoDuration('1µs'), { ns: 1000 })
  assertEquals(parseGoDuration('5'), { error: 'time: missing unit in duration "5"' })
  assertEquals(parseGoDuration('1d'), { error: 'time: unknown unit "d" in duration "1d"' })
  assertEquals(parseGoDuration(''), { error: 'time: invalid duration ""' })
  assertEquals(parseGoDuration('.s'), { error: 'time: invalid duration ".s"' })
})

Deno.test('argoDuration: a Go duration or bare seconds; positiveDuration refuses zero', () => {
  assertEquals(argoDuration(''), { ns: 0 })
  assertEquals(argoDuration('30'), { ns: 30 * SECOND })
  assertEquals(argoDuration('-5'), { ns: -5 * SECOND })
  assertEquals(argoDuration('1m'), { ns: 60 * SECOND })
  assertEquals(argoDuration('-1m'), { error: '"-1m" is negative' })
  assertEquals(argoDuration('soon'), { error: '"soon" is not a duration' })
  assertEquals(positiveDuration('0s'), { error: '"0s" is not a positive duration' })
  assertEquals(positiveDuration('30'), { error: '"30" is not a positive duration' })
})
