export const emptyRendererRetirement = {
  retireSender: () => ({
    requiredForAdmission: Promise.resolve(),
    detachedFromAdmission: Promise.resolve(),
  }),
  retireWorkspace: async () => undefined,
};
