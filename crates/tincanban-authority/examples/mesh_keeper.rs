use mesh_keeper::{GatewayError, cli};
use tincanban_authority::TincanbanAuthority;

#[tokio::main]
async fn main() -> Result<(), GatewayError> {
    cli::run(
        TincanbanAuthority::default,
        &std::env::args_os().skip(1).collect::<Vec<_>>(),
    )
    .await
}
