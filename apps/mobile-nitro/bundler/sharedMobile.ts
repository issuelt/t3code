interface BuildOptions {
  readonly resolve?: { readonly modules?: readonly string[] };
}

// Filtered Nitro installs omit Expo and apps/mobile/node_modules, even for shared Home sources.
export default function sharedMobile({ root }: { readonly root: string }) {
  return {
    name: "t3-shared-mobile",
    options(options: BuildOptions) {
      return {
        ...options,
        tsconfig: `${root}/tsconfig.json`,
        resolve: {
          ...options.resolve,
          modules: [...(options.resolve?.modules ?? ["node_modules"]), `${root}/node_modules`],
        },
      };
    },
  };
}
