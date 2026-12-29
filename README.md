> **MiloMatic base rebuild (v2.9.0).** This repo starts from MiloMatic/TizenBrew v2.1.3. TizenMilo is renamed back to TizenBrew, with stability fixes on top.
>
> - New **Logs** page in the app header. It shows debug events from the service and the module injector (CDP attach, page probe, script fetch, verify result, SDB relaunch, errors). Logs stay in memory on the TV and load when the app reconnects.
>
> - The module script is injected only after the YouTube page has a DOM. TizenBrew then checks that the script started (TizenTube patches `JSON.parse`) and tries again or shows an error if it did not.
> - TizenBrew no longer closes itself at startup to turn on debug mode. It opens normally and loads the module list. It relaunches in debug mode only when you open a module that needs the debugger, then opens that module.
> - If the debug relaunch fails, TizenBrew opens again in normal mode so the TV does not stay on a closed app.
> - Keys typed in a text box go to the TV keyboard. Back no longer leaves the Add Module page while you type.
> - The module injector now writes each step to the Logs page, so a failed TizenTube launch can be diagnosed from the TV.
> - Module files are fetched with a cache-buster, so a changed TizenTube script applies on the next launch.
> - The TizenTube script is injected as-is, with retries and a visible error if it fails. The hostname check was removed because YouTube can redirect to another host.
> - A mod module that is launched without debug mode now relaunches TizenBrew in debug mode and then opens the module.
> - Adding a module accepts short names, full GitHub URLs and npm links. The service also tries jsDelivr when GitHub raw is blocked on the TV network.
> - Module services get their own `global` object, so TizenTube's DIAL service no longer crashes on startup.
> - Failed modules show a "Failed to load" label and a message.
> - Debug relaunch is limited to once per 30 seconds, so the app does not close in a loop.
> - The module list loads without pressing Refresh: the service retries failed modules, pushes a changed list to the app, and the app keeps polling while a module is broken.
> - The service waits longer before the debug relaunch, and the app keeps trying to start and reach the service.
>
> **Install:** in Tizen App Manager, add the repo `palmbeach05/TizenBrew` and install the latest release. The release `.wgt` is unsigned; Tizen 7+ TVs re-sign it with your Samsung certificate on install.
>
> The in-app updater checks releases in `palmbeach05/TizenBrew`.

# 🍺 TizenBrew

<p align="center">
    <img width="700px" src="./.github/assets/TizenBrew_Official_Banner.png">
    <br>
    <sub> TizenBrew logo, banner and README by <a href="https://github.com/Zyborg777">@Zyborg777</a> </sub>
</p>

### Experience your favorite custom apps (such as [TizenTube](https://github.com/reisxd/TizenTube)) in a whole new way!
Thanks to TizenBrew, you can install newer apps without having to deal with Tizen Studio multiple times. Just one click
and you're done 🎊

<p align="center">
    <a href="https://discord.gg/m2P7v8Y2qR">
        <picture>
            <source height="24px" media="(prefers-color-scheme: dark)"
                srcset="https://user-images.githubusercontent.com/13122796/178032563-d4e084b7-244e-4358-af50-26bde6dd4996.png" />
            <img height="24px"
                src="https://user-images.githubusercontent.com/13122796/178032563-d4e084b7-244e-4358-af50-26bde6dd4996.png" />
        </picture>
    </a>&nbsp;&nbsp;&nbsp;
    <a href="https://t.me/tizenbrew">
        <picture>
            <source height="24px" media="(prefers-color-scheme: dark)"
                srcset="https://user-images.githubusercontent.com/13122796/178032213-faf25ab8-0bc3-4a94-a730-b524c96df124.png" />
            <img height="24px"
                src="https://user-images.githubusercontent.com/13122796/178032213-faf25ab8-0bc3-4a94-a730-b524c96df124.png" />
        </picture>
    </a>&nbsp;&nbsp;&nbsp;
    <a href="https://reddit.com/r/TizenTube">
        <picture>
            <source height="24px" media="(prefers-color-scheme: dark)"
                srcset="https://user-images.githubusercontent.com/13122796/178032351-9d9d5619-8ef7-470a-9eec-2744ece54553.png" />
            <img height="24px"
                src="https://user-images.githubusercontent.com/13122796/178032351-9d9d5619-8ef7-470a-9eec-2744ece54553.png" />
        </picture>
    </a>&nbsp;&nbsp;&nbsp;
    <a href="https://www.youtube.com/@tizenbrew">
        <picture>
            <source height="24px" media="(prefers-color-scheme: dark)"
                srcset="https://user-images.githubusercontent.com/13122796/178032714-c51c7492-0666-44ac-99c2-f003a695ab50.png" />
            <img height="24px"
                src="https://user-images.githubusercontent.com/13122796/178032714-c51c7492-0666-44ac-99c2-f003a695ab50.png" />
        </picture>
    </a>
</p>


# 🙌 Getting started

### You can read the [guide](./docs/README.md) down below to get started with TizenBrew ⬇️
<p align="left">
    <a href="./docs/README.md">
        <picture>
            <source height="50px" srcset="./.github/assets/TizenBrew_Guide_Button.png" />
            <img height="50px" src="./.github/assets/TizenBrew_Guide_Button.png" />
        </picture>
    </a>
</p>

# 💻 Making a module

You can read the [guide](./docs/MODULES.md) to make a module for TizenBrew.

# 💬 Translations

You can read the [guide](./docs/TRANSLATION.md) to translate TizenBrew into your native language.