export const buildUnitySerializedFile = ({
  version = 22,
  little = true,
  tree = false,
  types = [28, 114, 987654],
  objects = [0, 1, 0, 2],
  payloads,
  pathIds,
  platform = 13,
  engineVersion = "2021.3.32f1",
}: {
  version?: number;
  little?: boolean;
  tree?: boolean;
  types?: number[];
  objects?: number[];
  payloads?: Buffer[];
  pathIds?: bigint[];
  platform?: number;
  engineVersion?: string;
} = {}) => {
  const wide = version >= 22;
  const header = Buffer.alloc(wide ? 48 : 20);
  header.writeUInt32BE(version, 8);
  header[16] = little ? 0 : 1;
  const int = (value: number) => {
    const bytes = Buffer.alloc(4);
    if (little) bytes.writeInt32LE(value);
    else bytes.writeInt32BE(value);
    return bytes;
  };
  const long = (value: number | bigint) => {
    const bytes = Buffer.alloc(8);
    if (little) bytes.writeBigInt64LE(BigInt(value));
    else bytes.writeBigInt64BE(BigInt(value));
    return bytes;
  };
  const declarations = Buffer.concat([
    Buffer.from(engineVersion + "\0"),
    int(platform),
    Buffer.from([Number(tree)]),
    int(types.length),
    ...types.flatMap((id) => [
      int(id),
      Buffer.from([0, 255, 255]),
      Buffer.alloc(id === 114 ? 32 : 16),
      ...(tree
        ? [
            int(1),
            int(2),
            Buffer.alloc(version >= 19 ? 32 : 24),
            Buffer.from("x\0"),
            ...(version >= 21 ? [int(1), int(0)] : []),
          ]
        : []),
    ]),
    int(objects.length),
  ]);
  let dataBytes = 0;
  const ranges = objects.map((_, i) => {
    const data = payloads?.[i] ?? Buffer.alloc(1);
    const start = dataBytes;
    dataBytes += data.length;
    return { start, data };
  });
  const metadata = Buffer.concat([
    declarations,
    Buffer.alloc((4 - (declarations.length % 4)) % 4),
    ...objects.flatMap((index, i) => [
      long(pathIds?.[i] ?? i + 1),
      wide ? long(ranges[i]!.start) : int(ranges[i]!.start),
      int(ranges[i]!.data.length),
      int(index),
    ]),
    int(0),
    int(0),
    ...(version >= 20 ? [int(0)] : []),
    Buffer.alloc(1),
  ]);
  const offset = Math.ceil((header.length + metadata.length) / 16) * 16;
  const size = offset + dataBytes;
  if (wide) {
    header.writeUInt32BE(metadata.length, 20);
    header.writeBigUInt64BE(BigInt(size), 24);
    header.writeBigUInt64BE(BigInt(offset), 32);
  } else {
    header.writeUInt32BE(metadata.length, 0);
    header.writeUInt32BE(size, 4);
    header.writeUInt32BE(offset, 12);
  }
  return Buffer.concat([
    header,
    metadata,
    Buffer.alloc(offset - header.length - metadata.length),
    ...ranges.map((r) => r.data),
  ]);
};

export const unityString = (s: string, little = true) => {
  const payload = Buffer.from(s);
  const data = Buffer.alloc(4 + Math.ceil(payload.length / 4) * 4);
  if (little) data.writeInt32LE(payload.length);
  else data.writeInt32BE(payload.length);
  payload.copy(data, 4);
  return data;
};

export const unityPointer = (path: bigint, file = 0, little = true) => {
  const data = Buffer.alloc(12);
  if (little) {
    data.writeInt32LE(file);
    data.writeBigInt64LE(path, 4);
  } else {
    data.writeInt32BE(file);
    data.writeBigInt64BE(path, 4);
  }
  return data;
};

export const unityGameObject = (
  name: string,
  pointers: Buffer[],
  little = true,
) => {
  const count = Buffer.alloc(4);
  if (little) count.writeInt32LE(pointers.length);
  else count.writeInt32BE(pointers.length);
  return Buffer.concat([
    count,
    ...pointers,
    Buffer.alloc(4),
    unityString(name, little),
    Buffer.alloc(3),
  ]);
};

export const unitySceneFixture = (little = true) =>
  buildUnitySerializedFile({
    little,
    types: [1, 4, 28, 114],
    objects: [0, 1, 2, 3],
    pathIds: [-9007199254740993n, 99n, 3n, 4n],
    payloads: [
      unityGameObject(
        "Bánh",
        [unityPointer(99n, 0, little), unityPointer(4n, 0, little)],
        little,
      ),
      unityPointer(-9007199254740993n, 0, little),
      unityString("杏", little),
      Buffer.concat([
        unityPointer(-9007199254740993n, 0, little),
        Buffer.alloc(4),
        unityPointer(51n, 2, little),
        unityString("", little),
      ]),
    ],
  });
