use std::path::Path;

use mesh_keeper::{Effect, GatewayError, KeeperProvisioning};
use tincanban_authority::TincanbanAuthority;

#[tokio::main]
async fn main() -> Result<(), GatewayError> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match args.as_slice() {
        [command, invite, directory] if command == "join" => {
            let relay = std::env::var("TINCANBAN_KEEPER_RELAY_URL").ok();
            KeeperProvisioning::pair_invitation(
                invite.to_str().ok_or("Invalid Keeper invitation")?,
                Path::new(directory),
                relay.as_deref(),
            )
            .await?;
            println!("Keeper joined");
            Ok(())
        }
        [command, directory] if command == "run" || command == "inspect" => {
            open(Path::new(directory), command == "inspect").await
        }
        _ => Err(
            "Usage: tincanban-keeper join INVITATION DIRECTORY | run DIRECTORY | inspect DIRECTORY"
                .into(),
        ),
    }
}

async fn open(directory: &Path, inspect: bool) -> Result<(), GatewayError> {
    let keeper = KeeperProvisioning::load(&directory.join("provisioning.json"))?
        .open(TincanbanAuthority::default, directory)
        .await?;
    if inspect {
        let state = keeper.replica().read_projection().await;
        keeper.close().await?;
        println!("{}", serde_json::to_string(&state?)?);
        return Ok(());
    }

    println!("Keeper listening");
    let outcome = tokio::select! {
        result = keeper.run(|effect| async move {
            if matches!(effect, Effect::Invalidate { .. }) {
                println!("Workspace updated");
            }
            Ok(None)
        }, |message| eprintln!("{message}")) => result,
        result = tokio::signal::ctrl_c() => result.map_err(GatewayError::from),
    };
    let shutdown = keeper.close().await;
    outcome.and(shutdown)
}
