import { redis } from "./infra.js";
export { distance } from "./distance.js";
export interface Point {
  lat: number;
  lng: number;
}
export interface Location extends Point {
  at: number;
}
export async function ping(id: string, point: Point) {
  const loc = { ...point, at: Date.now() };
  await redis.eval(
    `local old=redis.call('ZSCORE',KEYS[2],ARGV[1])
  if old and tonumber(old)>tonumber(ARGV[4]) then return 0 end
  redis.call('GEOADD',KEYS[1],ARGV[3],ARGV[2],ARGV[1])
  redis.call('ZADD',KEYS[2],ARGV[4],ARGV[1])
  redis.call('SET',KEYS[3],ARGV[5],'PX',60000) return 1`,
    3,
    "riders:geo",
    "riders:last_seen",
    `loc:${id}`,
    id,
    loc.lat,
    loc.lng,
    loc.at,
    JSON.stringify(loc),
  );
  await redis.publish("rider-events", JSON.stringify({ rider_id: id }));
  return loc;
}
export async function location(id: string): Promise<Location | null> {
  const raw = await redis.get(`loc:${id}`);
  const loc = raw ? JSON.parse(raw) : null;
  return loc && Date.now() - loc.at < 60000 ? loc : null;
}
export async function nearby(point: Point, radius: number): Promise<string[]> {
  return (await redis.call(
    "GEOSEARCH",
    "riders:geo",
    "FROMLONLAT",
    point.lng,
    point.lat,
    "BYRADIUS",
    radius,
    "km",
    "ASC",
    "COUNT",
    1000,
  )) as string[];
}
export async function cleanupLocations() {
  return redis.eval(
    `local ids=redis.call('ZRANGEBYSCORE',KEYS[2],'-inf',ARGV[1],'LIMIT',0,1000)
  for _,id in ipairs(ids) do redis.call('ZREM',KEYS[1],id) redis.call('ZREM',KEYS[2],id) redis.call('DEL','loc:'..id) end
  return #ids`,
    2,
    "riders:geo",
    "riders:last_seen",
    Date.now() - 60000,
  );
}
