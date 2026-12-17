export class LocalStorage {
  constructor() {}
  getItem() { return null; }
  setItem() {}
  removeItem() {}
}

export const promises = {
  open: async () => ({
    read: async () => 0,
    close: async () => {}
  })
};
