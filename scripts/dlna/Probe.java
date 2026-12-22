import org.castman.poc.Renderer;
public class Probe {
    public static void main(String[] args) throws Exception {
        try (Renderer renderer = new Renderer(System.out::println)) {
            System.out.println("ready");
            Thread.sleep(900000);
        }
    }
}
