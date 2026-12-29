//! Headless enumeration probe: the EXACT calls `audio_enumerate` makes,
//! run on this device-less box to record the honest result (typed error or
//! device list). No stream is opened — enumeration only.
fn main() {
    match engine::native::list_output_devices() {
        Ok(devices) => {
            println!("outputs: {} device(s)", devices.len());
            for d in &devices {
                println!(
                    "  out: {} default={} configs={}",
                    d.name,
                    d.is_default,
                    d.configs.len()
                );
            }
        }
        Err(e) => println!("outputs: Err({e})"),
    }
    match engine::native::list_input_devices() {
        Ok(devices) => {
            println!("inputs: {} device(s)", devices.len());
            for d in &devices {
                println!(
                    "  in: {} default={} configs={}",
                    d.name,
                    d.is_default,
                    d.configs.len()
                );
            }
        }
        Err(e) => println!("inputs: Err({e})"),
    }
}
